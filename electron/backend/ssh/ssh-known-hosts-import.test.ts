import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import ssh2 from "ssh2";
import { parseKnownHosts } from "./ssh-known-hosts-import.js";

const { utils } = ssh2;
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();
const parsedKey = utils.parseKey(privateKey);
if (parsedKey instanceof Error) throw parsedKey;
const publicKey = parsedKey.getPublicSSH();
const algorithmLength = publicKey.readUInt32BE(0);
const algorithm = publicKey.subarray(4, 4 + algorithmLength).toString("utf8");
const blob = publicKey.toString("base64");

describe("known_hosts import parser", () => {
  test("parses host, host:port and [host]:port entries into fingerprints", () => {
    const result = parseKnownHosts(
      [
        `example.com ${algorithm} ${blob}`,
        `example.com:2222 ${algorithm} ${blob}`,
        `[example.com]:2200 ${algorithm} ${blob}`,
      ].join("\n"),
    );
    expect(result.entries.map(({ host, port }) => [host, port])).toEqual([
      ["example.com", 22],
      ["example.com", 2222],
      ["example.com", 2200],
    ]);
    expect(
      result.entries.every((entry) => entry.fingerprint.startsWith("SHA256:") && entry.keyType === algorithm),
    ).toBe(true);
    expect(result.skipped).toBe(0);
  });

  test("skips hashed, pattern, CA/revoked and malformed lines while expanding exact host lists", () => {
    const result = parseKnownHosts(
      [
        `|1|hash ${algorithm} ${blob}`,
        `*.example.com ${algorithm} ${blob}`,
        `one.example.com,two.example.com ${algorithm} ${blob}`,
        `@cert-authority example.com ${algorithm} ${blob}`,
        `@revoked example.com ${algorithm} ${blob}`,
        "example.com ssh-ed25519 not-a-valid-blob",
      ].join("\n"),
    );
    expect(result.entries.map(({ host }) => host)).toEqual(["one.example.com", "two.example.com"]);
    expect(result.skipped).toBe(5);
  });

  test("revocations exclude matching entries while preserving other names on the same line", () => {
    const result = parseKnownHosts(
      [`first.example,second.example ${algorithm} ${blob}`, `@revoked second.example ${algorithm} ${blob}`].join("\n"),
    );
    expect(result.entries.map(({ host }) => host)).toEqual(["first.example"]);
    expect(result.skipped).toBe(2);
  });

  test("wildcard revocation excludes the key from the whole preview", () => {
    const result = parseKnownHosts(`some.host ${algorithm} ${blob}\n@revoked * ${algorithm} ${blob}`);
    expect(result.entries).toEqual([]);
    expect(result.skipped).toBe(2);
  });

  test("counts a malformed revocation once", () => {
    expect(parseKnownHosts("@revoked host.invalid")).toEqual({ entries: [], skipped: 1 });
  });

  test("does not persist source text or comments as entries", () => {
    const result = parseKnownHosts(`# private note\n${`safe.example ${algorithm} ${blob}`}\n`);
    expect(result.entries).toHaveLength(1);
    expect(JSON.stringify(result.entries)).not.toContain("private note");
  });
});
