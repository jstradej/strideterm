import net from "node:net";
import { detectDevServers, type DevServerEndpoint, type LocalDevServer } from "../shared/dev-server-detection.js";

function listening(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host, port });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function live(endpoint: DevServerEndpoint) {
  if (endpoint.host !== "[::1]" && (await listening("127.0.0.1", endpoint.port))) return true;
  return endpoint.host !== "127.0.0.1" && listening("::1", endpoint.port);
}
interface Candidate {
  endpoint: DevServerEndpoint;
  announced: number;
  wasLive: boolean;
}
interface Source {
  workspaceId: string;
  title: string;
}

// Only the backend sees PTY output. The renderer cannot request a host, port or session to probe.
export class LocalDevServers {
  private tails = new Map<string, { text: string; at: number }>();
  private candidates = new Map<string, Map<number, Candidate>>();
  private record(sessionId: string, line: string) {
    const found = detectDevServers(line);
    if (!found.length) return;
    const entries = this.candidates.get(sessionId) ?? new Map<number, Candidate>();
    for (const endpoint of found) {
      entries.set(endpoint.port, { endpoint, announced: Date.now(), wasLive: false });
      if (entries.size > 8) entries.delete(entries.keys().next().value!);
    }
    this.candidates.set(sessionId, entries);
    if (this.candidates.size > 64) this.candidates.delete(this.candidates.keys().next().value!);
  }
  append(sessionId: string, data: string) {
    if (!data) return;
    const text = (this.tails.get(sessionId)?.text || "") + data.slice(-16384);
    const end = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
    if (end) this.record(sessionId, text.slice(0, end));
    if (end === text.length) this.tails.delete(sessionId);
    else this.tails.set(sessionId, { text: text.slice(end).slice(-256), at: Date.now() });
    if (this.tails.size > 128) this.tails.delete(this.tails.keys().next().value!);
  }
  remove(sessionId: string) {
    this.candidates.delete(sessionId);
    this.tails.delete(sessionId);
  }
  async list(source: (id: string) => Source | null): Promise<LocalDevServer[]> {
    for (const [id, tail] of this.tails) {
      if (Date.now() - tail.at < 250) continue;
      this.tails.delete(id);
      this.record(id, tail.text);
    }
    const checks: Array<() => Promise<LocalDevServer | null>> = [];
    for (const [id, entries] of this.candidates) {
      if (!source(id)) continue;
      for (const [port, item] of entries) {
        checks.push(async () => {
          const { endpoint, announced } = item;
          const ok = endpoint.conflict ? Date.now() - announced < 30000 : await live(endpoint);
          const current = source(id);
          if (!current || this.candidates.get(id)?.get(port) !== item) return null;
          if (!ok) {
            if (item.wasLive || Date.now() - announced > 10000) entries.delete(port);
            if (!entries.size) this.candidates.delete(id);
            return null;
          }
          item.wasLive = true;
          return { ...current, sessionId: id, ...endpoint };
        });
      }
    }
    const results: LocalDevServer[] = [];
    for (let offset = 0; offset < checks.length; offset += 8) {
      const batch = await Promise.all(checks.slice(offset, offset + 8).map((check) => check()));
      for (const result of batch) if (result) results.push(result);
    }
    return results;
  }
}
