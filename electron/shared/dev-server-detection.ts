export interface DevServerEndpoint {
  host: "localhost" | "127.0.0.1" | "[::1]";
  scheme: "https" | "http";
  port: number;
  conflict: boolean;
}
export interface LocalDevServer extends DevServerEndpoint {
  workspaceId: string;
  sessionId: string;
  title: string;
}

// Accept only fixed loopback origins. Never forward a path, query, credentials or arbitrary hostname.
export function detectDevServers(data: string): DevServerEndpoint[] {
  const results = new Map<number, DevServerEndpoint>();
  // eslint-disable-next-line security/detect-unsafe-regex
  const urls = /\b(https?):\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d{1,5})(?=[/?#\s]|$)/gi;
  for (const [, protocol, address, number] of data.matchAll(urls)) {
    const port = Number(number);
    const scheme = protocol.toLowerCase() === "https" ? "https" : "http";
    const host = address === "[::1]" || address === "127.0.0.1" ? address : "localhost";
    if (port > 0 && port <= 65535) results.set(port, { scheme, host, port, conflict: false });
  }
  // eslint-disable-next-line security/detect-unsafe-regex
  const conflicts =
    /(?:EADDRINUSE|address already in use)[^\r\n]{0,150}?:(\d{1,5})\b|\bport\s+(\d{1,5})\s+(?:is\s+)?(?:already\s+)?in use/gi;
  for (const match of data.matchAll(conflicts)) {
    const port = Number(match[1] || match[2]);
    if (port > 0 && port <= 65535) results.set(port, { host: "localhost", scheme: "http", port, conflict: true });
  }
  return [...results.values()];
}
