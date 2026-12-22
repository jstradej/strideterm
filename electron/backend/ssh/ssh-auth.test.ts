import { describe, expect, test, vi } from "vitest";
import type { CredentialStore } from "../shared/credential-store.js";
import { buildAuth } from "./ssh-auth.js";

function storeOf(entries: Record<string, string>) {
  const getSecret = vi.fn((ref: string) => entries[ref] ?? "");
  const hasSecret = vi.fn((ref: string) => ref in entries);
  return { getSecret, hasSecret, store: { getSecret, hasSecret } as unknown as CredentialStore };
}

describe("buildAuth secret references", () => {
  test.each([
    ["passwordRef", "password", "cred:token"],
    ["passwordRef", "password", "ssh:key:k1"],
    ["keyRef", "publickey", "jira:c1:pat"],
    ["keyRef", "publickey", "ssh:password:h1"],
  ])("never reads %s naming a secret of another kind", async (field, method, ref) => {
    const { store, getSecret, hasSecret } = storeOf({ [ref]: "foreign" });

    const auth = await buildAuth({ auth: { methods: [method], [field]: ref } }, store);

    expect(getSecret).not.toHaveBeenCalledWith(ref);
    expect(hasSecret).not.toHaveBeenCalledWith(ref);
    expect(auth.password).toBeUndefined();
    expect(auth.privateKey).toBeUndefined();
    if (method === "password") expect(auth.promptPassword).toBe(true);
    else expect(auth.unavailableMethods).toEqual(["publickey"]);
  });

  test("falls back to the key's own passphrase when the named one is foreign", async () => {
    const { store, getSecret } = storeOf({
      "ssh:key:k1": "private",
      "ssh:passphrase:ssh:key:k1": "phrase",
      "cred:token": "foreign",
    });

    const auth = await buildAuth(
      { auth: { methods: ["publickey"], keyRef: "ssh:key:k1", passphraseRef: "cred:token" } },
      store,
    );

    expect(getSecret).not.toHaveBeenCalledWith("cred:token");
    expect(auth).toMatchObject({ privateKey: "private", passphrase: "phrase" });
  });

  test("reads SSH refs of the matching kind", async () => {
    const { store } = storeOf({ "ssh:key:k1": "private", "ssh:passphrase:x": "phrase", "ssh:password:h1": "pw" });

    const auth = await buildAuth(
      {
        auth: {
          methods: ["publickey", "password"],
          keyRef: "ssh:key:k1",
          passphraseRef: "ssh:passphrase:x",
          passwordRef: "ssh:password:h1",
        },
      },
      store,
    );

    expect(auth).toMatchObject({ privateKey: "private", passphrase: "phrase", password: "pw" });
  });
});
