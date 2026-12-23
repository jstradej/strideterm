import { describe, it, expect } from "vitest";
import { detectDevServers } from "./dev-server-detection.js";
describe("local server announcements", () => {
  it("extracts only loopback origins and never keeps paths or query strings", () => {
    expect(detectDevServers("https://[::1]:5173/login?token=secret http://127.0.0.1:8080/")).toEqual([
      { host: "[::1]", port: 5173, scheme: "https", conflict: false },
      { host: "127.0.0.1", port: 8080, scheme: "http", conflict: false },
    ]);
    expect(
      detectDevServers(
        "http://localhost:5000@external http://localhost.evil:3000 http://example.com:5173 http://localhost:99999",
      ),
    ).toEqual([]);
  });
  it("detects explicit collision diagnostics", () => {
    expect(
      detectDevServers("Error: listen EADDRINUSE: address already in use :::3000\nPort 8080 is already in use")
        .filter((e) => e.conflict)
        .map((e) => e.port),
    ).toEqual([3000, 8080]);
  });
});
