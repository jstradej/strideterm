import { describe, expect, test } from "vitest";
import { buildSystemSshArgs } from "./session-ssh-args.js";
import type { HostRecord } from "./session-manager-support.js";
import type { SshManager } from "./ssh/ssh-manager.js";
import { REQUIRED_HYBRID_KEX } from "../shared/ssh-connection.js";

const ML_DSA = "ssh-mldsa44-ed25519";
const ML_DSA_BEFORE_10_6 = "ssh-mldsa44-ed25519@openssh.com";

/** Stands in for an OpenSSH client that answers `-Q HostKeyAlgorithms` with these names. */
function client(...names: string[]): string[] {
  const script = `if (process.argv.slice(1).join(" ") === "-Q HostKeyAlgorithms") console.log(${JSON.stringify(names.join("\n"))})`;
  return [process.execPath, "-e", script, "--"];
}

const credentialStore = {} as SshManager["credentialStore"];

function host(advanced: Record<string, unknown> = {}, jump?: string[]): HostRecord {
  return { id: "target", host: "target.example", advanced, ...(jump ? { jump } : {}) };
}

function optionValues(args: string[], name: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-o" && args[i + 1].startsWith(`${name}=`)) found.push(args[i + 1].slice(name.length + 1));
  }
  return found;
}

describe("system SSH hybrid security options", () => {
  test("keeps existing arguments unchanged when no required policy is enabled", async () => {
    const { args } = await buildSystemSshArgs(host(), credentialStore);
    expect(args).toEqual(["--", "target.example"]);
  });

  test("an explicit verification policy applies to interactive connections and probes stay strict", async () => {
    const target = { ...host(), hostKeyPolicy: "warn" };
    const interactive = await buildSystemSshArgs(target, credentialStore);
    expect(optionValues(interactive.args, "StrictHostKeyChecking")).toEqual(["ask"]);
    expect(optionValues(interactive.args, "ControlPath")).toEqual(["none"]);
    const probe = await buildSystemSshArgs(target, credentialStore, { nonInteractiveCommand: "true" });
    expect(optionValues(probe.args, "StrictHostKeyChecking")).toEqual(["yes"]);
  });

  test("passes the same restrictions to WSL OpenSSH and the native client", async () => {
    const target = host({ requireHybridKex: true, requireMlDsa: true });
    const sshCommand = client(ML_DSA);
    const native = await buildSystemSshArgs(target, credentialStore, { sshCommand });
    const wsl = await buildSystemSshArgs(target, credentialStore, { distro: "Ubuntu", sshCommand });
    expect(wsl.args).toEqual(native.args);
    expect(optionValues(wsl.args, "KexAlgorithms")).toEqual([REQUIRED_HYBRID_KEX]);
    expect(optionValues(wsl.args, "HostKeyAlgorithms")).toEqual([ML_DSA]);
  });

  test("requires exact hybrid KEX and disables proxy and control socket reuse", async () => {
    const { args } = await buildSystemSshArgs(host({ requireHybridKex: true }), credentialStore);
    expect(optionValues(args, "KexAlgorithms")).toEqual([REQUIRED_HYBRID_KEX]);
    expect(optionValues(args, "ProxyJump")).toEqual(["none"]);
    expect(optionValues(args, "ProxyCommand")).toEqual(["none"]);
    expect(optionValues(args, "ControlPath")).toEqual(["none"]);
    expect(optionValues(args, "ControlMaster")).toEqual(["no"]);
  });

  test.each([
    ["10.6", ML_DSA, ["ssh-ed25519", ML_DSA, "ssh-mldsa44-ed25519-cert"]],
    [
      "before 10.6",
      ML_DSA_BEFORE_10_6,
      ["ssh-ed25519", ML_DSA_BEFORE_10_6, "ssh-mldsa44-ed25519-cert-v01@openssh.com"],
    ],
  ])(
    "requires hybrid host and user signatures by the name OpenSSH %s knows",
    async (_version, hybridSignature, names) => {
      const { args } = await buildSystemSshArgs(host({ requireMlDsa: true }), credentialStore, {
        sshCommand: client(...names),
      });
      expect(optionValues(args, "HostKeyAlgorithms")).toEqual([hybridSignature]);
      expect(optionValues(args, "PubkeyAcceptedAlgorithms")).toEqual([hybridSignature]);
      expect(optionValues(args, "PubkeyAuthentication")).toEqual(["yes"]);
      expect(optionValues(args, "PreferredAuthentications")).toEqual(["publickey"]);
      expect(optionValues(args, "PasswordAuthentication")).toEqual(["no"]);
      expect(optionValues(args, "KbdInteractiveAuthentication")).toEqual(["no"]);
    },
  );

  test.each([
    ["does not know the algorithm", client("ssh-ed25519"), /installed OpenSSH does not support/],
    ["cannot be started", ["/nonexistent/ssh"], /could not ask OpenSSH/],
  ])("blocks the connection when the client %s", async (_case, sshCommand, message) => {
    await expect(buildSystemSshArgs(host({ requireMlDsa: true }), credentialStore, { sshCommand })).rejects.toThrow(
      message,
    );
  });

  test("applies policies to noninteractive verification commands too", async () => {
    const { args } = await buildSystemSshArgs(host({ requireHybridKex: true, requireMlDsa: true }), credentialStore, {
      nonInteractiveCommand: "true",
      sshCommand: client(ML_DSA),
    });
    expect(optionValues(args, "KexAlgorithms")).toEqual([REQUIRED_HYBRID_KEX]);
    expect(optionValues(args, "PubkeyAcceptedAlgorithms")).toEqual([ML_DSA]);
    expect(optionValues(args, "PasswordAuthentication")).toEqual(["no"]);
    expect(optionValues(args, "ControlPath")).toEqual(["none"]);
  });

  test("rejects explicit ProxyJump chains when target policy cannot be enforced on every hop", async () => {
    await expect(buildSystemSshArgs(host({ requireHybridKex: true }, ["jump-id"]), credentialStore)).rejects.toThrow(
      /cannot be enforced through ProxyJump/,
    );
  });

  test("rejects ProxyJump when any resolved jump host has its own required policy", async () => {
    const jumpHost: HostRecord = { id: "jump-id", host: "jump.example", advanced: { requireMlDsa: true } };
    const sshManager = { getHost: (id: string) => (id === jumpHost.id ? jumpHost : null) } as SshManager;
    await expect(buildSystemSshArgs(host({}, [jumpHost.id]), credentialStore, { sshManager })).rejects.toThrow(
      /cannot be enforced for every ProxyJump hop/,
    );
  });

  test("rejects password sign-in conflicts with required ML-DSA", async () => {
    await expect(
      buildSystemSshArgs(host({ requireMlDsa: true, passwordSignIn: true }), credentialStore),
    ).rejects.toThrow(/requires public-key authentication/);
  });
});
