/// <reference types="node" />
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import ssh2 from "ssh2";

const { utils } = ssh2;

export interface ImportedKnownHost {
  host: string;
  port: number;
  fingerprint: string;
  keyType: string;
  line: number;
}

/** One address to import: the suggested key and, when the file lists several types, every key to choose from. */
export interface KnownHostCandidate extends ImportedKnownHost {
  options?: ImportedKnownHost[];
}

/** The order Built-in SSH asks servers for a key in, so the first one is what a server normally presents. */
const KEY_TYPE_ORDER = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
  "ssh-dss",
];

/**
 * What an address with these lines would import; null when two different keys of one type contradict each other, as
 * nothing says which one is current.
 */
export function knownHostCandidate(lines: ImportedKnownHost[]): KnownHostCandidate | null {
  const options = lines.filter(
    (entry, index) => lines.findIndex((other) => other.fingerprint === entry.fingerprint) === index,
  );
  if (new Set(options.map((entry) => entry.keyType)).size < options.length) return null;
  const rank = ({ keyType }: ImportedKnownHost) =>
    KEY_TYPE_ORDER.includes(keyType) ? KEY_TYPE_ORDER.indexOf(keyType) : KEY_TYPE_ORDER.length;
  options.sort((a, b) => rank(a) - rank(b));
  return options.length > 1 ? { ...options[0], options } : options[0];
}

export interface KnownHostsPreview {
  path: string;
  digest: string;
  entries: ImportedKnownHost[];
  skipped: number;
}

const MAX_KNOWN_HOSTS_BYTES = 5 * 1024 * 1024;

export function defaultKnownHostsPath(): string {
  return path.join(homedir(), ".ssh", "known_hosts");
}

function parseHostToken(token: string): { host: string; port: number } | null {
  if (!token || token.startsWith("|") || /[*?!]/.test(token) || token.includes(",")) return null;
  let host = token;
  let port = 22;
  if (token.startsWith("[")) {
    const end = token.indexOf("]");
    if (end < 2) return null;
    host = token.slice(1, end);
    const suffix = token.slice(end + 1);
    if (suffix && !/^:\d{1,5}$/.test(suffix)) return null;
    if (suffix) port = Number(suffix.slice(1));
  } else if (token.includes(":") && isIP(token) !== 6) {
    const hostPort = /^([^:]+):(\d{1,5})$/.exec(token);
    if (!hostPort) return null;
    host = hostPort[1];
    port = Number(hostPort[2]);
  }
  if (/[[\]@/|]/.test(host) || (host.includes(":") && isIP(host) !== 6)) return null;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: host.toLowerCase(), port };
}

function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

export function parseKnownHosts(text: string): { entries: ImportedKnownHost[]; skipped: number } {
  const entries: ImportedKnownHost[] = [];
  const revoked = new Set<string>();
  const revokedPatterns = new Set<string>();
  let skipped = 0;
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const fields = trimmed.split(/\s+/);
    const isRevoked = fields[0] === "@revoked";
    if (fields[0].startsWith("@") && !isRevoked) {
      skipped++;
      return;
    }
    const offset = isRevoked ? 1 : 0;
    if (fields.length < offset + 3) {
      skipped++;
      return;
    }
    const addresses = fields[offset].split(",").map(parseHostToken);
    if (!isRevoked && addresses.some((address) => !address)) {
      skipped++;
      return;
    }
    const keyType = fields[offset + 1];
    const keyBase64 = fields[offset + 2];
    const blob = Buffer.from(keyBase64, "base64");
    if (blob.length === 0 || blob.toString("base64").replace(/=+$/, "") !== keyBase64.replace(/=+$/, "")) {
      skipped++;
      return;
    }
    let parsed: ReturnType<typeof utils.parseKey>;
    try {
      parsed = utils.parseKey(`${keyType} ${keyBase64}`);
    } catch {
      skipped++;
      return;
    }
    if (
      !parsed ||
      Array.isArray(parsed) ||
      parsed instanceof Error ||
      typeof parsed.type !== "string" ||
      parsed.type !== keyType ||
      !blob.equals(parsed.getPublicSSH())
    ) {
      skipped++;
      return;
    }
    // A revocation with a pattern or hashed address cannot be resolved by
    // this importer. Conservatively exclude that key from the entire import.
    const fp = fingerprint(blob);
    if (isRevoked) skipped++;
    if (isRevoked && addresses.some((address) => !address)) {
      revokedPatterns.add(fp);
      return;
    }
    for (const address of addresses) {
      if (!address) continue;
      const identity = `${address.host}:${address.port}:${fp}`;
      if (isRevoked) revoked.add(identity);
      else entries.push({ ...address, fingerprint: fp, keyType: parsed.type, line: index + 1 });
    }
  });
  const accepted = entries.filter(
    (entry) =>
      !revokedPatterns.has(entry.fingerprint) && !revoked.has(`${entry.host}:${entry.port}:${entry.fingerprint}`),
  );
  return { entries: accepted, skipped: skipped + entries.length - accepted.length };
}

export async function readKnownHosts(filePath?: string): Promise<KnownHostsPreview> {
  const resolvedPath = !filePath
    ? defaultKnownHostsPath()
    : filePath.startsWith("~/")
      ? path.join(homedir(), filePath.slice(2))
      : path.resolve(filePath);
  const regularFileError = "Choose a regular known_hosts file. Folders and symbolic links are not supported.";
  try {
    const info = await lstat(resolvedPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(regularFileError);
    const file = await open(
      resolvedPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const current = await file.stat();
      if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino) throw new Error(regularFileError);
      if (current.size > MAX_KNOWN_HOSTS_BYTES) throw new Error("Choose a known_hosts file no larger than 5 MiB.");
      // Bound the read even if another program appends keys while the preview loads.
      const bytes = Buffer.alloc(current.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== current.size) throw new Error("The known_hosts file changed while being read. Preview it again.");
      const source = bytes.subarray(0, offset);
      return {
        path: resolvedPath,
        digest: createHash("sha256").update(source).digest("hex"),
        ...parseKnownHosts(source.toString("utf8")),
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case "ENOENT":
        throw new Error("No known_hosts file was found. Check the path or enter the full path to another file.", {
          cause: error,
        });
      case "EPERM":
      case "EACCES":
        throw new Error("Permission denied. Choose a known_hosts file you can read.", { cause: error });
      case "ELOOP":
        throw new Error(regularFileError, { cause: error });
      default:
        throw error;
    }
  }
}
