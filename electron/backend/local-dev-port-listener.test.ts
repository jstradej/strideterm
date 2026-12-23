import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { LocalDevServers } from "./local-dev-port-listener.js";

describe("local server discovery", () => {
  const source = () => ({ workspaceId: "ws", title: "Vite" });
  it("validates split output against an actual listener, respects the viewing window and expires stopped servers", async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const servers = new LocalDevServers();
    try {
      servers.append("ws:id", "Local: https://127.0.0.1:" + String(port).slice(0, -1));
      servers.append("ws:id", String(port).slice(-1) + "/login?private=1\r\n");
      expect(await servers.list(() => null)).toEqual([]);
      expect(await servers.list(source)).toEqual([
        { ...source(), sessionId: "ws:id", port, scheme: "https", host: "127.0.0.1", conflict: false },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(await servers.list(source)).toEqual([]);
  });
  it("forgets conflicts after a short interval and clears candidates on exit", async () => {
    const servers = new LocalDevServers();
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      servers.append("ws:id", "Port 3000 is already in use\n");
      expect(await servers.list(source)).toMatchObject([{ port: 3000, conflict: true }]);
      clock.mockReturnValue(31000);
      expect(await servers.list(source)).toEqual([]);
      servers.append("ws:id", "Port 5173 is already in use\n");
      servers.remove("ws:id");
      expect(await servers.list(source)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});
