import { describe, test, expect, vi } from "vitest";
import { TelegramManager } from "./telegram-manager.js";
import type { TelegramConnectionConfig, TelegramWorkspaceInfo } from "./telegram-manager.js";
import { makeCredentialStore, makeConnection, makeWorkspace } from "../../test/helpers/telegram-manager-harness.js";

// TelegramWorkspaceInfo is used in the windowSlot validation tests at the bottom.
let tunnelTicketSequence = 0;

// ---------------------------------------------------------------------------
// promptStartAfterCreate — runtime → manager reverse channel
// ---------------------------------------------------------------------------

describe("promptStartAfterCreate", () => {
  test("stores confirm-action pending for start-existing-task and sends confirm/cancel keyboard", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 700 } };
    };

    await manager.promptStartAfterCreate({
      chatId: "12345",
      workspaceId: "new-task-ws",
      description: "do the thing",
      parentName: "main-repo",
      cwd: "/projects/main",
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("confirm-action");
    expect(pending?.pendingCmd?.type).toBe("start-existing-task");
    expect(pending?.pendingCmd?.workspaceId).toBe("new-task-ws");

    expect(sentBodies).toHaveLength(1);
    const markup = sentBodies[0].reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    expect(markup.inline_keyboard[0][0].callback_data).toBe("c");
    expect(markup.inline_keyboard[0][1].callback_data).toBe("x");
  });

  test("noop when chatId has no matching connection", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 701 } };
    };

    await manager.promptStartAfterCreate({
      chatId: "99999",
      workspaceId: "x",
      description: "y",
      parentName: "z",
      cwd: "/q",
    });

    expect(sentBodies).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// /tunnel — surface remote URL (LAN / Cloudflare) on the user's phone
// ---------------------------------------------------------------------------

describe("/tunnel command", () => {
  test("/tunnel reports Cloudflare public URL with copy + open buttons when connected", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setTunnelInfoGetter(() => ({
      remoteEnabled: true,
      lanUrls: [
        "http://192.168.1.20:7333/?token=MASTER-DO-NOT-LEAK-123456",
        "http://10.0.0.5:7333/?token=MASTER-DO-NOT-LEAK-123456",
      ],
      cloudflareUrl: "https://blah-blah.trycloudflare.com",
      createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
      cloudflareStatus: "connected",
      tunnelMode: "cloudflare",
    }));

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8000 } };
    };

    const msg = { message_id: 800, chat: { id: 12345 }, text: "/tunnel" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentBodies).toHaveLength(1);
    const body = sentBodies[0];
    const text = body.text as string;
    // Every destination carries its own short-lived browser ticket.
    expect(text).toContain("blah-blah.trycloudflare.com");
    expect(text).toContain("ticket=test-ticket-");
    expect(JSON.stringify(body)).not.toContain("MASTER-DO-NOT-LEAK-123456");
    expect(text).not.toContain("profileId=");
    const embeddedTickets = [...text.matchAll(/ticket=(test-ticket-[^`]+)/g)].map((match) => match[1]);
    expect(new Set(embeddedTickets).size).toBe(3);
    // LAN URLs are listed underneath as fallbacks.
    expect(text).toContain("192.168.1.20:7333");
    expect(text).toContain("10.0.0.5:7333");

    // Inline keyboard contains an "Open public" button + per-LAN open buttons.
    const markup = body.reply_markup as { inline_keyboard: Array<Array<{ text: string; url: string }>> };
    const urls = markup.inline_keyboard.flatMap((row) => row.map((b) => b.url));
    expect(urls.some((u) => u.includes("trycloudflare.com"))).toBe(true);
    expect(urls.some((u) => u.includes("192.168.1.20"))).toBe(true);
  });

  test("/tunnel falls back to LAN URLs when Cloudflare is not connected", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setTunnelInfoGetter(() => ({
      remoteEnabled: true,
      lanUrls: ["http://192.168.1.20:7333/?token=abc"],
      cloudflareUrl: "",
      createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
      cloudflareStatus: "idle",
      tunnelMode: "lan-only",
    }));

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8001 } };
    };

    const msg = { message_id: 801, chat: { id: 12345 }, text: "/tunnel" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentBodies).toHaveLength(1);
    const text = sentBodies[0].text as string;
    expect(text).toContain("192.168.1.20:7333");
    expect(text).not.toContain("trycloudflare");
  });

  test("/tunnel binds the selected profile into each one-use ticket, not into the shared URL", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);
    manager.setProfilesGetter(() => [{ id: "work", name: "Work" }]);
    manager.setWindowSlotsGetter(() => [{ id: "win-work", profileId: "work" }]);
    const ticketProfiles: string[] = [];
    manager.setTunnelInfoGetter(() => ({
      remoteEnabled: true,
      lanUrls: ["http://192.168.1.20:7333/?token=abc"],
      cloudflareUrl: "https://blah-blah.trycloudflare.com",
      createBrowserTicket: (profileId: string, _origin: string) => {
        ticketProfiles.push(profileId);
        return `test-ticket-${++tunnelTicketSequence}`;
      },
      cloudflareStatus: "connected",
      tunnelMode: "cloudflare",
    }));

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8006 } };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 806, chat: { id: 12345 }, text: "/tunnel" },
      makeConnection({ profileId: "work" }),
      "token123",
    );

    const text = sentBodies[0].text as string;
    expect(text).not.toContain("profileId=work");
    expect(text).toContain("ticket=test-ticket-");
    expect(ticketProfiles).toEqual(["work", "work"]);
    const markup = sentBodies[0].reply_markup as { inline_keyboard: Array<Array<{ url: string }>> };
    expect(
      markup.inline_keyboard
        .flatMap((row) => row.map((button) => button.url))
        .every((url) => url.includes("ticket=test-ticket-")),
    ).toBe(true);
  });

  test("/tunnel prompts unbound chats when multiple desktop profiles are open", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setProfilesGetter(() => [
      { id: "personal", name: "Personal" },
      { id: "work", name: "Work" },
    ]);
    manager.setWindowSlotsGetter(() => [
      { id: "win-personal", profileId: "personal" },
      { id: "win-work", profileId: "work" },
    ]);
    manager.setTunnelInfoGetter(() => ({
      remoteEnabled: true,
      lanUrls: ["http://192.168.1.20:7333/?token=abc"],
      cloudflareUrl: "",
      createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
      cloudflareStatus: "idle",
      tunnelMode: "lan-only",
    }));

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8007 } };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 807, chat: { id: 12345 }, text: "/tunnel" },
      makeConnection(),
      "token123",
    );

    expect(sentBodies).toHaveLength(1);
    const text = sentBodies[0].text as string;
    expect(text).toContain("Pick a profile");
    // Choices are PROFILES, not windows — a profile open in several windows
    // is one choice, and window selection is a separate concern.
    expect(text).toContain("Personal");
    expect(text).toContain("Work");
    expect(text).not.toContain("192.168.1.20");
  });

  test("/tunnel says remote access is off when nothing is configured", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setTunnelInfoGetter(() => ({
      remoteEnabled: false,
      lanUrls: [],
      cloudflareUrl: "",
      createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
      cloudflareStatus: "idle",
      tunnelMode: "off",
    }));

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8002 } };
    };

    const msg = { message_id: 802, chat: { id: 12345 }, text: "/tunnel" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentBodies).toHaveLength(1);
    const text = sentBodies[0].text as string;
    expect(text.toLowerCase()).toContain("remote access is");
    expect(text.toLowerCase()).toContain("off");
  });

  test("/tunnel is the LAN/Cloudflare answer it has always been — the relay is not one of its transports", async () => {
    // The managed relay is a third transport for the MOBILE APP only. Telegram's /tunnel hands a
    // human a URL to paste into a browser, and a relay origin is useless there: it answers nothing
    // without a signed viewer grant, which only the paired app can obtain. So this command must
    // keep knowing nothing about the relay — and "must keep" is why this is a test and not a
    // comment. Wiring it in later would be a product decision, and this is where it gets made.
    const fsp = await import("node:fs");
    const path = await import("node:path");
    const source = fsp.readFileSync(path.resolve(process.cwd(), "electron/backend/telegram-manager.ts"), "utf8");
    expect(source).not.toMatch(/relay/i);

    // And the one input it has still carries only the two transports it always carried.
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    let info: Record<string, unknown> = {};
    manager.setTunnelInfoGetter(() => {
      info = {
        remoteEnabled: true,
        lanUrls: ["http://192.168.1.20:7333/?token=abc"],
        cloudflareUrl: "",
        createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
        cloudflareStatus: "disconnected",
        tunnelMode: "lan-only",
      };
      return info as unknown as ReturnType<Parameters<typeof manager.setTunnelInfoGetter>[0]>;
    });

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8000 } };
    };
    const msg = { message_id: 808, chat: { id: 12345 }, text: "/tunnel" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].text as string).toContain("192.168.1.20:7333");
    expect(sentBodies[0].text as string).not.toMatch(/relay/i);
  });

  test("plain 'tunnel' alias and '/url' alias both reach handler", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setTunnelInfoGetter(() => ({
      remoteEnabled: true,
      lanUrls: ["http://10.0.0.1:7333/?token=t"],
      cloudflareUrl: "",
      createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
      cloudflareStatus: "idle",
      tunnelMode: "lan-only",
    }));

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8003 } };
    };

    for (const variant of ["tunnel", "/tunnel", "url", "/URL", " /tunnel "]) {
      sentBodies.length = 0;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (manager as any)._handleMessage(
        { message_id: 810, chat: { id: 12345 }, text: variant },
        makeConnection(),
        "token123",
      );
      expect(sentBodies.length).toBe(1);
      expect((sentBodies[0].text as string).toLowerCase()).toContain("strideterm tunnel");
    }
  });

  test("clicking mn:tunnel in main menu dispatches to /tunnel handler", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setTunnelInfoGetter(() => ({
      remoteEnabled: true,
      lanUrls: ["http://10.0.0.1:7333/?token=t"],
      cloudflareUrl: "",
      createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
      cloudflareStatus: "idle",
      tunnelMode: "lan-only",
    }));

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8004 } };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(
      { id: "cq", from: { id: 1 }, message: { message_id: 130, chat: { id: 12345 }, text: "" }, data: "mn:tunnel" },
      makeConnection(),
      "token123",
    );

    const text = sentBodies[sentBodies.length - 1].text as string;
    expect(text.toLowerCase()).toContain("strideterm tunnel");
  });

  test("/tunnel without getter set yields a clear warning instead of crashing", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8005 } };
    };

    const msg = { message_id: 803, chat: { id: 12345 }, text: "/tunnel" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentBodies).toHaveLength(1);
    const text = sentBodies[0].text as string;
    expect(text.toLowerCase()).toContain("not available");
  });
});

// ---------------------------------------------------------------------------
// /tunnel reconnect — restart a dropped Cloudflare tunnel from chat
// ---------------------------------------------------------------------------

describe("/tunnel reconnect", () => {
  function makeTunnelInfo(overrides: Record<string, unknown> = {}) {
    return {
      remoteEnabled: true,
      lanUrls: ["http://192.168.1.20:7333/?token=abc"],
      cloudflareUrl: "",
      createBrowserTicket: (_profileId: string, _origin: string) => `test-ticket-${++tunnelTicketSequence}`,
      cloudflareStatus: "idle",
      tunnelMode: "cloudflare",
      canReconnect: true,
      ...overrides,
    };
  }

  function makeManager(info: Record<string, unknown>, reconnect?: () => Promise<void>) {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    manager.setTunnelInfoGetter(() => info as any);
    if (reconnect) {
      manager.setTunnelReconnectHandler(reconnect);
    }

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 8100 } };
    };
    return { manager, sentBodies };
  }

  test("/tunnel offers a Reconnect button when the tunnel is down and reconnect is allowed", async () => {
    const { manager, sentBodies } = makeManager(makeTunnelInfo(), async () => {});

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 820, chat: { id: 12345 }, text: "/tunnel" },
      makeConnection(),
      "token123",
    );

    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].text as string).toContain("down");
    const markup = sentBodies[0].reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    };
    const reconnectButton = markup.inline_keyboard.flat().find((b) => b.callback_data === "tn:r");
    expect(reconnectButton).toBeTruthy();
    expect(reconnectButton!.text).toContain("Reconnect");
  });

  test("/tunnel offers a Restart button when connected (zombie-tunnel escape hatch)", async () => {
    const { manager, sentBodies } = makeManager(
      makeTunnelInfo({ cloudflareUrl: "https://up.trycloudflare.com", cloudflareStatus: "connected" }),
      async () => {},
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 821, chat: { id: 12345 }, text: "/tunnel" },
      makeConnection(),
      "token123",
    );

    const markup = sentBodies[0].reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    };
    const restartButton = markup.inline_keyboard.flat().find((b) => b.callback_data === "tn:r");
    expect(restartButton).toBeTruthy();
    expect(restartButton!.text).toContain("Restart");
  });

  test("/tunnel hides the Reconnect button when the runtime forbids reconnect", async () => {
    const { manager, sentBodies } = makeManager(makeTunnelInfo({ canReconnect: false }), async () => {});

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 822, chat: { id: 12345 }, text: "/tunnel" },
      makeConnection(),
      "token123",
    );

    const markup = sentBodies[0].reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string }>>;
    };
    expect(markup.inline_keyboard.flat().some((b) => b.callback_data === "tn:r")).toBe(false);
  });

  test("tn:r button invokes the reconnect handler and re-sends the fresh tunnel URL", async () => {
    const info = makeTunnelInfo();
    const reconnect = vi.fn(async () => {
      // Simulate the runtime bringing the tunnel back up.
      info.cloudflareUrl = "https://fresh.trycloudflare.com";
      info.cloudflareStatus = "connected";
    });
    const { manager, sentBodies } = makeManager(info, reconnect);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(
      { id: "cq", from: { id: 1 }, message: { message_id: 140, chat: { id: 12345 }, text: "" }, data: "tn:r" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).toHaveBeenCalledTimes(1);
    const texts = sentBodies.map((b) => String(b.text ?? ""));
    expect(texts.some((t) => t.includes("Reconnecting"))).toBe(true);
    expect(texts.some((t) => t.includes("fresh.trycloudflare.com"))).toBe(true);
  });

  test("typed '/tunnel reconnect' and bare 'reconnect' aliases invoke the handler", async () => {
    for (const variant of ["/tunnel reconnect", "tunnel reconnect", "/reconnect", "reconnect"]) {
      const info = makeTunnelInfo();
      const reconnect = vi.fn(async () => {
        info.cloudflareUrl = "https://fresh.trycloudflare.com";
        info.cloudflareStatus = "connected";
      });
      const { manager } = makeManager(info, reconnect);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (manager as any)._handleMessage(
        { message_id: 823, chat: { id: 12345 }, text: variant },
        makeConnection(),
        "token123",
      );

      expect(reconnect).toHaveBeenCalledTimes(1);
    }
  });

  test("reconnect is refused (handler never called) when the runtime forbids it", async () => {
    const reconnect = vi.fn(async () => {});
    const { manager, sentBodies } = makeManager(makeTunnelInfo({ canReconnect: false }), reconnect);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(
      { id: "cq", from: { id: 1 }, message: { message_id: 141, chat: { id: 12345 }, text: "" }, data: "tn:r" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).not.toHaveBeenCalled();
    const texts = sentBodies.map((b) => String(b.text ?? ""));
    expect(texts.some((t) => t.toLowerCase().includes("not available"))).toBe(true);
  });

  test("reconnect while the tunnel is already connecting is rejected without calling the handler", async () => {
    const reconnect = vi.fn(async () => {});
    const { manager, sentBodies } = makeManager(makeTunnelInfo({ cloudflareStatus: "connecting" }), reconnect);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 824, chat: { id: 12345 }, text: "/tunnel reconnect" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).not.toHaveBeenCalled();
    const texts = sentBodies.map((b) => String(b.text ?? ""));
    expect(texts.some((t) => t.includes("already in progress"))).toBe(true);
  });

  test("reconnect against a connected tunnel asks for force confirmation instead of bouncing", async () => {
    const reconnect = vi.fn(async () => {});
    const { manager, sentBodies } = makeManager(
      makeTunnelInfo({ cloudflareUrl: "https://up.trycloudflare.com", cloudflareStatus: "connected" }),
      reconnect,
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 825, chat: { id: 12345 }, text: "/tunnel reconnect" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).not.toHaveBeenCalled();
    const prompt = sentBodies.find((b) => String(b.text ?? "").includes("connected"));
    expect(prompt).toBeTruthy();
    const markup = prompt!.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    };
    const forceButton = markup.inline_keyboard.flat().find((b) => b.callback_data === "tn:f");
    expect(forceButton).toBeTruthy();
    expect(forceButton!.text).toContain("Force restart");
  });

  test("tn:f force-restarts a tunnel that still reports connected", async () => {
    const info = makeTunnelInfo({ cloudflareUrl: "https://stale.trycloudflare.com", cloudflareStatus: "connected" });
    const reconnect = vi.fn(async () => {
      info.cloudflareUrl = "https://fresh.trycloudflare.com";
      info.cloudflareStatus = "connected";
    });
    const { manager, sentBodies } = makeManager(info, reconnect);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(
      { id: "cq", from: { id: 1 }, message: { message_id: 142, chat: { id: 12345 }, text: "" }, data: "tn:f" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).toHaveBeenCalledTimes(1);
    const texts = sentBodies.map((b) => String(b.text ?? ""));
    expect(texts.some((t) => t.includes("Reconnecting"))).toBe(true);
    expect(texts.some((t) => t.includes("fresh.trycloudflare.com"))).toBe(true);
  });

  test("typed '/tunnel reconnect force' restarts a connected tunnel without the button", async () => {
    const info = makeTunnelInfo({ cloudflareUrl: "https://stale.trycloudflare.com", cloudflareStatus: "connected" });
    const reconnect = vi.fn(async () => {
      info.cloudflareUrl = "https://fresh.trycloudflare.com";
    });
    const { manager } = makeManager(info, reconnect);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 827, chat: { id: 12345 }, text: "/tunnel reconnect force" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  test("tn:f is still refused when the runtime forbids reconnect", async () => {
    const reconnect = vi.fn(async () => {});
    const { manager, sentBodies } = makeManager(
      makeTunnelInfo({
        canReconnect: false,
        cloudflareUrl: "https://up.trycloudflare.com",
        cloudflareStatus: "connected",
      }),
      reconnect,
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(
      { id: "cq", from: { id: 1 }, message: { message_id: 143, chat: { id: 12345 }, text: "" }, data: "tn:f" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).not.toHaveBeenCalled();
    const texts = sentBodies.map((b) => String(b.text ?? ""));
    expect(texts.some((t) => t.toLowerCase().includes("not available"))).toBe(true);
  });

  test("reconnect failure reports the error back to chat", async () => {
    const reconnect = vi.fn(async () => {
      throw new Error("origin probe failed");
    });
    const { manager, sentBodies } = makeManager(makeTunnelInfo(), reconnect);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 826, chat: { id: 12345 }, text: "/tunnel reconnect" },
      makeConnection(),
      "token123",
    );

    expect(reconnect).toHaveBeenCalledTimes(1);
    const texts = sentBodies.map((b) => String(b.text ?? ""));
    expect(texts.some((t) => t.includes("Tunnel reconnect failed"))).toBe(true);
    expect(texts.some((t) => t.includes("origin probe failed"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Telegram dispatch — windowSlot validation (PR 3 audit)
// ---------------------------------------------------------------------------

describe("TelegramManager windowSlot validation for /task", () => {
  function makeWorkspace(id: string, profileId: string): TelegramWorkspaceInfo {
    return {
      id,
      name: `Workspace ${id}`,
      profileId,
      cwd: `/tmp/${id}`,
      kind: "terminal",
      parentWorkspaceId: "",
      panels: [],
      starred: false,
    };
  }

  test("profile choices are the existing profiles — desktop windows are not required", () => {
    // Commands are profile-scoped: a profile with no desktop window is a
    // perfectly valid target (runtime-only commands run headless; window-
    // needing ones resolve/spawn a window separately).
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.setProfilesGetter(() => [
      { id: "p1", name: "P1" },
      { id: "p2", name: "P2" },
    ]);
    manager.setWindowSlotsGetter(() => []);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ids = ((manager as any)._profileChoices() as Array<{ id: string }>).map((c) => c.id);
    expect(ids).toEqual(["p1", "p2"]);
  });

  test("a profile open in several windows is ONE profile choice, not one per window", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.setProfilesGetter(() => [
      { id: "p1", name: "P1" },
      { id: "p2", name: "P2" },
    ]);
    manager.setWindowSlotsGetter(() => [
      { id: "w1", profileId: "p1" },
      { id: "w2", profileId: "p1" },
      { id: "w3", profileId: "p2" },
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ids = ((manager as any)._profileChoices() as Array<{ id: string }>).map((c) => c.id);
    expect(ids).toEqual(["p1", "p2"]);
  });

  test("explicit profile choices resolve when the profile exists, even without a desktop window", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.setProfilesGetter(() => [
      { id: "p1", name: "P1" },
      { id: "p2", name: "P2" },
    ]);
    manager.setWindowSlotsGetter(() => [{ id: "w2", profileId: "p2" }]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any)._resolveCommandProfile(makeConnection(), "p1")?.profileId).toBe("p1");
    // A profile that doesn't exist at all is still rejected.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any)._resolveCommandProfile(makeConnection(), "p-gone")).toBeNull();
  });

  test("proceeds when profile p1 is in windowSlot W2 (targets W2)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.setProfilesGetter(() => [
      { id: "p1", name: "P1" },
      { id: "p2", name: "P2" },
    ]);
    // p1 is in W2 (second slot), p2 is in W1 (first slot)
    manager.setWindowSlotsGetter(() => [
      { id: "w1", profileId: "p2" },
      { id: "w2", profileId: "p1" },
    ]);
    manager.setWorkspacesGetter(() => [makeWorkspace("ws1", "p1")]);

    const conn = makeConnection({ profileId: "p1" });
    const commands: unknown[] = [];
    manager.on("command", (cmd) => commands.push(cmd));

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = vi.fn(async (_token: string, _chatId: string, text: string) => {
      sentTexts.push(text);
      return { ok: true, result: { message_id: 1 } };
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleTaskCommand("12345", "token123", conn);

    // Should NOT reject with "not open" error — p1 is in W2
    const rejectedByWindow = sentTexts.some((t) => t.toLowerCase().includes("not open"));
    expect(rejectedByWindow).toBe(false);
  });

  test("/task proceeds when the profile has NO desktop window (task creation is runtime-only)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.setProfilesGetter(() => [
      { id: "p1", name: "P1" },
      { id: "p2", name: "P2" },
    ]);
    // Only p2 has a window slot — p1 does not. /task must still work: the
    // task workspace lives in the profile and runs headless.
    manager.setWindowSlotsGetter(() => [{ id: "w1", profileId: "p2" }]);
    manager.setWorkspacesGetter(() => [makeWorkspace("ws1", "p1")]);

    const conn = makeConnection({ profileId: "p1" });
    const commands: unknown[] = [];
    manager.on("command", (cmd) => commands.push(cmd));

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = vi.fn(async (_token: string, _chatId: string, text: string) => {
      sentTexts.push(text);
      return { ok: true, result: { message_id: 1 } };
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleTaskCommand("12345", "token123", conn);

    // No "not open in any desktop window" rejection — the flow proceeds to
    // workspace selection for the profile.
    const rejectedByWindow = sentTexts.some((t) => t.toLowerCase().includes("not open"));
    expect(rejectedByWindow).toBe(false);
    expect(sentTexts.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// _handleMenuCommand — /menu MarkdownV2 escape
// ---------------------------------------------------------------------------

describe("_handleMenuCommand — MarkdownV2 escape", () => {
  test("/menu sends message successfully (no unescaped MarkdownV2 hyphens crash the send)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.setWorkspacesGetter(() => []);
    manager.setProfilesGetter(() => []);
    manager.setWindowSlotsGetter(() => []);

    const apiCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = vi.fn(async (_token: string, method: string, params: Record<string, unknown>) => {
      apiCalls.push({ method, params });
      return { ok: true, result: { message_id: 1 } };
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMenuCommand("12345", "token123");

    // The api call must have been attempted (not swallowed by a .catch due to parse error)
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0].method).toBe("sendMessage");

    // The text must not contain unescaped hyphens inside italic spans (_..._).
    // A hyphen immediately preceded by an unescaped letter inside an italic
    // span would cause Telegram MarkdownV2 to reject the whole message.
    const text = apiCalls[0].params.text as string;
    expect(text).toContain("Profile\\-specific");
    expect(text).not.toMatch(/_[^_]*[^\\]-[^_]*_/);
  });
});

describe("TelegramManager — profiles without desktop windows are valid command targets", () => {
  // Reuse the helper from the enclosing describe block scope.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeCredentialStore(data: Record<string, string>): any {
    return {
      get: (key: string) => Promise.resolve(data[key] ?? null),
      set: vi.fn(() => Promise.resolve()),
      delete: vi.fn(() => Promise.resolve()),
      list: vi.fn(() => Promise.resolve(Object.keys(data))),
    };
  }

  test("profile with lastActiveWorkspaceId but no windowSlot IS listed in _profileChoices", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // p2 has saved lastActiveWorkspaceId (from a prior visual switch) but no
    // open window. Commands are profile-scoped — it stays selectable.
    manager.setProfilesGetter(() => [
      { id: "p1", name: "P1" },
      { id: "p2", name: "P2", lastActiveWorkspaceId: "ws2" },
    ]);
    // Only p1 has a windowSlot.
    manager.setWindowSlotsGetter(() => [{ id: "w1", profileId: "p1" }]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const choices = (manager as any)._profileChoices() as Array<{ id: string }>;
    const ids = choices.map((c) => c.id);
    expect(ids).toContain("p1");
    expect(ids).toContain("p2");
  });
});

// ---------------------------------------------------------------------------
// Multi-window profile — forwarding dedupe and the screenshot window menu
// ---------------------------------------------------------------------------

describe("TelegramManager — multiple windows per profile", () => {
  test("forwardAlert sends ONE message per matching connection even with two windows of the profile", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "tok1" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ id: "tg-1", botTokenRef: "cred:tg-1", forwardKinds: [], profileId: "work" })]);
    // The profile is open in TWO desktop windows — irrelevant to forwarding:
    // Telegram messages are per connection+alert, never per window.
    manager.setWindowSlotsGetter(() => [
      { id: "win-1", profileId: "work" },
      { id: "win-2", profileId: "work" },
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
      workspaceProfileId: "work",
    });

    expect(calledWith).toEqual(["tg-1"]);
  });

  test("/screenshot with a multi-window profile shows the window menu instead of guessing", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);
    manager.setProfilesGetter(() => [{ id: "work", name: "Work" }]);
    manager.setWindowSlotsGetter(() => [
      { id: "win-1", profileId: "work", activeWorkspaceId: "ws-a", lastFocusedAt: 1000 },
      { id: "win-2", profileId: "work", activeWorkspaceId: "ws-b", lastFocusedAt: 3000 },
    ]);
    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "ws-a", name: "Alpha", profileId: "work" }),
      makeWorkspace({ id: "ws-b", name: "Beta", profileId: "work" }),
    ]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 9001 } };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 901, chat: { id: 12345 }, text: "/screenshot" },
      makeConnection({ profileId: "work" }),
      "token123",
    );

    expect(sentBodies).toHaveLength(1);
    const markup = sentBodies[0].reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    const buttons = markup.inline_keyboard.flat();
    expect(buttons.some((b) => b.callback_data === "ssn:f")).toBe(true);
    expect(buttons.some((b) => b.callback_data === "ssn:0" && b.text.includes("Alpha"))).toBe(true);
    expect(buttons.some((b) => b.callback_data === "ssn:1" && b.text.includes("Beta"))).toBe(true);
    expect(buttons.some((b) => b.callback_data === "ss:w")).toBe(true);
  });

  test("ssn:<idx> picks the explicit window; ssn:f picks the most recently focused", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);
    manager.setProfilesGetter(() => [{ id: "work", name: "Work" }]);
    manager.setWindowSlotsGetter(() => [
      { id: "win-1", profileId: "work", activeWorkspaceId: "ws-a", lastFocusedAt: 1000 },
      { id: "win-2", profileId: "work", activeWorkspaceId: "ws-b", lastFocusedAt: 3000 },
    ]);
    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "ws-a", name: "Alpha", profileId: "work" }),
      makeWorkspace({ id: "ws-b", name: "Beta", profileId: "work" }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 9002 } });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    // Open the menu (sets the pending request), then pick window index 0.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 902, chat: { id: 12345 }, text: "/screenshot" },
      makeConnection({ profileId: "work" }),
      "token123",
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleScreenshotWindowCallback("ssn:0", "12345", "token123", 9002);

    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe("screenshot-current");
    expect(emitted[0].windowId).toBe("win-1");

    // Re-open and pick "current focused" — win-2 has the highest lastFocusedAt.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 903, chat: { id: 12345 }, text: "/screenshot" },
      makeConnection({ profileId: "work" }),
      "token123",
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleScreenshotWindowCallback("ssn:f", "12345", "token123", 9003);

    expect(emitted).toHaveLength(2);
    expect(emitted[1].windowId).toBe("win-2");
  });

  test("ss:c with several profile windows re-routes to the window menu instead of emitting", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);
    manager.setProfilesGetter(() => [{ id: "work", name: "Work" }]);
    manager.setWindowSlotsGetter(() => [
      { id: "win-1", profileId: "work", activeWorkspaceId: "ws-a", lastFocusedAt: 1000 },
      { id: "win-2", profileId: "work", activeWorkspaceId: "ws-b", lastFocusedAt: 3000 },
    ]);
    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "ws-a", name: "Alpha", profileId: "work" }),
      makeWorkspace({ id: "ws-b", name: "Beta", profileId: "work" }),
    ]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 9004 } };
    };
    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    // Seed a screenshot-mode pending (single-window style) and then click
    // "Current workspace" while the profile actually has two windows.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set("12345", {
      type: "screenshot-mode-selection",
      workspaceId: "",
      panelId: "",
      createdAt: Date.now(),
      workspaceChoices: [],
      activeProfileId: "work",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleScreenshotModeCallback("ss:c", "12345", "token123", 9004);

    expect(emitted).toHaveLength(0);
    expect(sentBodies).toHaveLength(1);
    const markup = sentBodies[0].reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(markup.inline_keyboard.flat().some((b) => b.callback_data === "ssn:0")).toBe(true);
  });

  test("promptNoWindowForScreenshot sends a clear error with a Pick workspace button", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);
    manager.setWorkspacesGetter(() => [makeWorkspace({ id: "ws-a", name: "Alpha", profileId: "work" })]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 9005 } };
    };

    await manager.promptNoWindowForScreenshot("12345", "work");

    expect(sentBodies).toHaveLength(1);
    expect(String(sentBodies[0].text)).toContain("No current desktop window exists");
    const markup = sentBodies[0].reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(markup.inline_keyboard.flat().some((b) => b.callback_data === "ss:w")).toBe(true);
    // The pending request is primed so ss:w leads straight to the workspace list.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("screenshot-mode-selection");
    expect(pending?.activeProfileId).toBe("work");
    expect(pending?.workspaceChoices?.map((w: { id: string }) => w.id)).toEqual(["ws-a"]);
  });

  test("recordWindowResolution writes profileId, window, reason and candidate count to the audit log", () => {
    const cred = makeCredentialStore({});
    const audits: Array<Record<string, unknown>> = [];
    const auditLogStore = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      logEntry: (entry: any) => {
        audits.push(entry);
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const manager = new TelegramManager({ credentialStore: cred, auditLogStore: auditLogStore as any });

    manager.recordWindowResolution({
      chatId: "12345",
      operation: "screenshotWorkspace",
      profileId: "work",
      selectedWindowId: "win-2",
      reason: "workspace-visible",
      candidateWindowCount: 2,
    });

    expect(audits).toHaveLength(1);
    expect(audits[0].operation).toBe("windowResolution");
    const summary = String(audits[0].summary);
    expect(summary).toContain("op=screenshotWorkspace");
    expect(summary).toContain("profileId=work");
    expect(summary).toContain("selectedWindowId=win-2");
    expect(summary).toContain("reason=workspace-visible");
    expect(summary).toContain("candidateWindowCount=2");
  });
});

// ---------------------------------------------------------------------------
// Command profile resolution — chat pin + only-open-profile default + /profile
// ---------------------------------------------------------------------------

describe("TelegramManager — command profile resolution (pin + open-window default)", () => {
  function setup(opts: {
    profiles: Array<{ id: string; name: string }>;
    slots: Array<{ id: string; profileId: string }>;
    workspaces?: TelegramWorkspaceInfo[];
  }) {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setProfilesGetter(() => opts.profiles);
    manager.setWindowSlotsGetter(() => opts.slots);
    manager.setWorkspacesGetter(() => opts.workspaces ?? []);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 1 } };
    };
    return { manager, sentTexts };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function send(manager: any, text: string, connOverrides: Partial<TelegramConnectionConfig> = {}) {
    await manager._handleMessage(
      { message_id: 1, chat: { id: 12345 }, text },
      makeConnection(connOverrides),
      "token123",
    );
  }

  const TWO_PROFILES = [
    { id: "p1", name: "Personal" },
    { id: "p2", name: "Work" },
  ];

  function workTask(): TelegramWorkspaceInfo {
    return makeWorkspace({
      id: "work-task",
      name: "work-task",
      kind: "task",
      profileId: "p2",
      task: { state: "running", description: "Work" },
    });
  }

  test("auto-targets the only OPEN profile when several profiles are defined (no picker)", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [{ id: "w1", profileId: "p2" }],
      workspaces: [workTask()],
    });
    await send(manager, "/status");

    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(false);
    // One-time notice tells the user where commands land.
    expect(sentTexts.some((t) => t.includes("Acting on profile") && t.includes("Work"))).toBe(true);
    expect(sentTexts.some((t) => t.includes("work\\-task"))).toBe(true);
  });

  test("announces the acting profile only once per chat, not on every command", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [{ id: "w1", profileId: "p2" }],
      workspaces: [workTask()],
    });
    await send(manager, "/status");
    await send(manager, "/status");

    const notices = sentTexts.filter((t) => t.includes("Acting on profile"));
    expect(notices).toHaveLength(1);
  });

  test("still asks when several profiles are open in windows", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [
        { id: "w1", profileId: "p1" },
        { id: "w2", profileId: "p2" },
      ],
    });
    await send(manager, "/status");

    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(true);
  });

  test("remembers the picker choice — follow-up commands skip the picker", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [
        { id: "w1", profileId: "p1" },
        { id: "w2", profileId: "p2" },
      ],
      workspaces: [workTask()],
    });
    await send(manager, "/status");
    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(true);

    // Reply "2" → Work; the command runs scoped and the pick is pinned.
    await send(manager, "2");
    expect(sentTexts.some((t) => t.includes("work\\-task"))).toBe(true);

    sentTexts.length = 0;
    await send(manager, "/status");
    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(false);
    expect(sentTexts.some((t) => t.includes("work\\-task"))).toBe(true);
    // Picking from the picker pre-seeds the announce map — no redundant notice.
    expect(sentTexts.some((t) => t.includes("Acting on profile"))).toBe(false);
  });

  test("a pin to a deleted profile is dropped and resolution falls through", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [{ id: "w1", profileId: "p1" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pinnedProfileByChat.set("12345", "p-gone");
    await send(manager, "/status");

    // Falls through to the only-open-profile default (p1), no picker.
    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(false);
    expect(sentTexts.some((t) => t.includes("Acting on profile") && t.includes("Personal"))).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pinnedProfileByChat.has("12345")).toBe(false);
  });

  test("connection binding wins over a chat pin", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [],
      workspaces: [workTask()],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pinnedProfileByChat.set("12345", "p1");
    await send(manager, "/status", { profileId: "p2" });

    // Scoped to the connection-bound Work profile, silently (no notice).
    expect(sentTexts.some((t) => t.includes("work\\-task"))).toBe(true);
    expect(sentTexts.some((t) => t.includes("Acting on profile"))).toBe(false);
  });

  test("/profile shows the acting profile and a numbered switch list", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [{ id: "w1", profileId: "p2" }],
    });
    await send(manager, "/profile");

    const text = sentTexts.join("\n");
    expect(text).toContain("Commands target profile");
    expect(text).toContain("Work");
    expect(text).toContain("only profile open in a window");
    expect(text).toContain("Switch to:");
    expect(text).toContain("Personal");
  });

  test("/profile reply pins the chosen profile for follow-up commands", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [
        { id: "w1", profileId: "p1" },
        { id: "w2", profileId: "p2" },
      ],
      workspaces: [workTask()],
    });
    await send(manager, "/profile");
    await send(manager, "2");
    expect(sentTexts.some((t) => t.includes("Profile pinned") && t.includes("Work"))).toBe(true);

    sentTexts.length = 0;
    await send(manager, "/status");
    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(false);
    expect(sentTexts.some((t) => t.includes("work\\-task"))).toBe(true);
  });

  test("/profile clear unpins — ambiguous commands ask again", async () => {
    const { manager, sentTexts } = setup({
      profiles: TWO_PROFILES,
      slots: [
        { id: "w1", profileId: "p1" },
        { id: "w2", profileId: "p2" },
      ],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pinnedProfileByChat.set("12345", "p2");
    await send(manager, "/profile clear");
    expect(sentTexts.some((t) => t.includes("Profile pin cleared"))).toBe(true);

    sentTexts.length = 0;
    await send(manager, "/status");
    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(true);
  });

  test("/profile clear without a pin reports there was nothing to clear", async () => {
    const { manager, sentTexts } = setup({ profiles: TWO_PROFILES, slots: [] });
    await send(manager, "/profile clear");
    expect(sentTexts.some((t) => t.includes("No profile pin was set"))).toBe(true);
  });

  test("/profile on a connection-bound chat explains the Settings binding (no picker)", async () => {
    const { manager, sentTexts } = setup({ profiles: TWO_PROFILES, slots: [] });
    await send(manager, "/profile", { profileId: "p2" });

    const text = sentTexts.join("\n");
    expect(text).toContain("bound to profile");
    expect(text).toContain("Work");
    expect(text).not.toContain("Switch to:");
  });

  test("single defined profile still resolves directly with no notice (unchanged behavior)", async () => {
    const { manager, sentTexts } = setup({
      profiles: [{ id: "p1", name: "Personal" }],
      slots: [],
    });
    await send(manager, "/status");

    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(false);
    expect(sentTexts.some((t) => t.includes("Acting on profile"))).toBe(false);
  });

  test("no window slots getter → multiple profiles still ask (no smart default available)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setProfilesGetter(() => TWO_PROFILES);
    manager.setWorkspacesGetter(() => []);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 1 } };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 1, chat: { id: 12345 }, text: "/status" },
      makeConnection(),
      "token123",
    );

    expect(sentTexts.some((t) => t.includes("Pick a profile"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// _tokenForChat — shared connection+token resolution (dedup of the 6
// "look up conn by chatId, then look up its token" call sites)
// ---------------------------------------------------------------------------

describe("_tokenForChat resolution (exercised via notifyChat and sendScreenshotPng)", () => {
  test("notifyChat sends when the chat resolves to a connection with a stored token", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = async (_token: string, _chatId: string, text: string) => {
      sentTexts.push(text);
    };

    await manager.notifyChat("12345", "Hello");
    expect(sentTexts).toEqual(["Hello"]);
  });

  test("notifyChat no-ops when chatId has no matching connection", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = async (_token: string, _chatId: string, text: string) => {
      sentTexts.push(text);
    };

    await manager.notifyChat("no-such-chat", "Hello");
    expect(sentTexts).toHaveLength(0);
  });

  test("notifyChat no-ops when the connection's token was never stored", async () => {
    const cred = makeCredentialStore({}); // botTokenRef is set, but no secret behind it
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = async (_token: string, _chatId: string, text: string) => {
      sentTexts.push(text);
    };

    await manager.notifyChat("12345", "Hello");
    expect(sentTexts).toHaveLength(0);
  });

  test("sendScreenshotPng resolves the same connection/token pair and sends the photo", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const photoCalls: Array<{ token: string; chatId: string }> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendPhoto = async (token: string, chatId: string) => {
      photoCalls.push({ token, chatId });
    };

    await manager.sendScreenshotPng("12345", Buffer.from([1, 2, 3]), "myproject");
    expect(photoCalls).toEqual([{ token: "token123", chatId: "12345" }]);
  });

  test("sendScreenshotPng no-ops when chatId has no matching connection", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const photoCalls: unknown[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendPhoto = async () => {
      photoCalls.push(true);
    };

    await manager.sendScreenshotPng("no-such-chat", Buffer.from([1, 2, 3]), "myproject");
    expect(photoCalls).toHaveLength(0);
  });

  test("sendScreenshotPng no-ops when the connection's token was never stored", async () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const photoCalls: unknown[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendPhoto = async () => {
      photoCalls.push(true);
    };

    await manager.sendScreenshotPng("12345", Buffer.from([1, 2, 3]), "myproject");
    expect(photoCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// _helpText — /help text command vs /menu "Help" button
//
// NOTE: these two call paths render DIFFERENT text (a pre-existing
// divergence discovered while extracting the shared helper, not introduced
// by it — see review notes). The "short" (/menu button) variant predates
// the /tunnel and /profile commands and was never updated to mention them.
// Both exact strings are pinned here rather than merged into one.
// ---------------------------------------------------------------------------

describe("_helpText — /help command vs /menu Help button", () => {
  test("/help text command sends the full command list (includes /tunnel and /profile)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = async (_token: string, _chatId: string, text: string) => {
      sentTexts.push(text);
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 1, chat: { id: 12345 }, text: "/help" },
      makeConnection(),
      "token123",
    );

    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("interactive main menu \\(recommended on mobile\\)");
    expect(sentTexts[0]).toContain("`/tunnel` — get the strIDEterm remote URL");
    expect(sentTexts[0]).toContain("`/tunnel reconnect` — restart the Cloudflare tunnel");
    expect(sentTexts[0]).toContain("`/profile` — show or switch which profile commands target");
  });

  test("/menu Help button sends a shorter list, missing /tunnel and /profile", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = async (_token: string, _chatId: string, text: string) => {
      sentTexts.push(text);
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMenuCallback("mn:help", "12345", "token123", makeConnection());

    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("`/menu` — interactive main menu");
    expect(sentTexts[0]).not.toContain("recommended on mobile");
    expect(sentTexts[0]).not.toContain("/tunnel");
    expect(sentTexts[0]).not.toContain("/profile");
  });

  test("documents that the two variants are not identical (pre-existing divergence)", () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const full = (manager as any)._helpText("full");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const short = (manager as any)._helpText("short");
    expect(full).not.toBe(short);
  });
});

// ---------------------------------------------------------------------------
// _takePendingOrExpire — shared pending-state validity + expiry gate for
// inline-button callback handlers (dedup of 4 near-identical expiry checks)
// ---------------------------------------------------------------------------

describe("_takePendingOrExpire (exercised via worktree-mode and file-mode callbacks)", () => {
  test("worktree-mode callback: still-valid pending is taken and acted on", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const answers: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._answerText = async (_token: string, _chatId: string, _messageId: number, text: string) => {
      answers.push(text);
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set("12345", {
      type: "worktree-mode-selection",
      workspaceId: "ws-1",
      panelId: "panel-1",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "main-repo",
        parentCwd: "/projects/main",
        useWorktree: false,
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleWorktreeModeCallback("m:d", "12345", "token123", 1);

    // Pending was taken (transitioned to task-description), not expired.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("task-description");
    expect(answers.some((a) => a.includes("Task will run directly in"))).toBe(true);
    expect(answers.some((a) => a.includes("expired"))).toBe(false);
  });

  test("worktree-mode callback: expired pending is dropped with the worktree-specific expiry text", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const answers: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._answerText = async (_token: string, _chatId: string, _messageId: number, text: string) => {
      answers.push(text);
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set("12345", {
      type: "worktree-mode-selection",
      workspaceId: "ws-1",
      panelId: "panel-1",
      createdAt: Date.now() - 11 * 60 * 1000, // older than the 10-minute PENDING_TIMEOUT_MS
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "main-repo",
        parentCwd: "/projects/main",
        useWorktree: false,
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleWorktreeModeCallback("m:d", "12345", "token123", 1);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has("12345")).toBe(false);
    expect(answers).toEqual(["⚠️ Option expired — run `/task` again\\."]);
  });

  test("file-mode callback: still-valid pending is taken and emits send-task-file", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._answerText = async () => {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._audit = () => {};

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set("12345", {
      type: "file-mode-selection",
      workspaceId: "ws-1",
      panelId: "panel-1",
      createdAt: Date.now(),
      pendingFilePath: "src/index.ts",
    });

    const emitted: unknown[] = [];
    manager.on("command", (cmd) => emitted.push(cmd));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleFileModeCallback("f:a", "12345", "token123", 2);

    expect(emitted).toHaveLength(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((emitted[0] as any).type).toBe("send-task-file");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has("12345")).toBe(false);
  });

  test("file-mode callback: expired pending is dropped with the generic expiry text (no /task suffix)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const answers: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._answerText = async (_token: string, _chatId: string, _messageId: number, text: string) => {
      answers.push(text);
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set("12345", {
      type: "file-mode-selection",
      workspaceId: "ws-1",
      panelId: "panel-1",
      createdAt: Date.now() - 11 * 60 * 1000,
      pendingFilePath: "src/index.ts",
    });

    const emitted: unknown[] = [];
    manager.on("command", (cmd) => emitted.push(cmd));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleFileModeCallback("f:a", "12345", "token123", 2);

    expect(emitted).toHaveLength(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has("12345")).toBe(false);
    expect(answers).toEqual(["⚠️ Option expired\\."]);
  });
});
