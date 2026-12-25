import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createCredentialStore } from "./shared/credential-store.js";
import { createInMemoryMobileFirebaseTransport } from "./mobile/mobile-firebase-transport.js";
import { accountDepsCapture } from "../../test/helpers/runtime-mocks.js";
import {
  registerRuntimeCleanup,
  configureInMemoryMobileRuntime,
  createFixture,
  ENCRYPTING_SAFE_STORAGE,
  fixtures,
  tempPaths,
} from "../../test/helpers/runtime-harness.js";
import { readSourceFamily } from "../../test/helpers/source-family.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

// ---------------------------------------------------------------------------
// The desktop installation is the security principal (review 2 §"Multiwindow a více počítačů")
// ---------------------------------------------------------------------------
//
// Three claims the review asks to be made explicit rather than left implicit:
//
//   - a BrowserWindow is not a principal. Windows are renderers; the runtime constructs exactly
//     one MobileManager, one device id and one keypair, and no window path creates a Firebase
//     identity or a crypto identity of its own.
//   - a second process over the same data dir is the SAME installation, not another consumer. In
//     production `requestSingleInstanceLock` — scoped per data dir via `app.name`, electron/main.ts
//     — stops the second process before it ever builds a runtime; the security-relevant half, that
//     it would in any case be the same identity rather than a new one, is what is asserted here,
//     because that is what also holds across a restart, a crash recovery and a `--data-dir` relaunch.
//   - two data dirs are two independent desktops, even for the same person on one OS account.
describe("desktop installation identity (review 2 §Multiwindow)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: matches this file's fixture typing
  async function mobileIdentityOf(fixture: any): Promise<{ deviceId: string; publicKey: string }> {
    const manager = fixture.runtime._mobileManagerForTest();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only reach into a private field, mirrors this file's existing (telegramManager as any) pattern
    const deviceId = (manager as any).ownDeviceId as string;
    // The public key is only observable through the QR the desktop offers, which is the right
    // place to read it: that is the value a phone pins, so "same installation" has to mean the
    // same value here or every existing pairing is silently broken.
    await fixture.runtime.setMobileEnabled(true);
    const invitation = await fixture.runtime.createMobilePairingInvitation({
      profileAllowlist: ["default"],
      capabilities: ["task.control"],
    });
    await fixture.runtime.cancelMobilePairingInvitation();
    return { deviceId, publicKey: invitation.desktopPublicKey as string };
  }

  async function createMobileFixture(dataDir?: string) {
    configureInMemoryMobileRuntime();
    return createFixture({
      dataDir,
      dependencies: {
        safeStorage: ENCRYPTING_SAFE_STORAGE,
        createMobileFirebaseTransport: () => createInMemoryMobileFirebaseTransport(),
      },
    });
  }

  test("the runtime builds exactly one MobileManager, whatever the window slots say", async () => {
    // Two window slots in state — the closest a backend test gets to "two windows open" — and the
    // manager is still one object. Nothing about windows reaches the mobile layer at all, which is
    // why one command has one side effect and one event is sealed once per DEVICE rather than per
    // window (asserted directly in mobile-manager.test.ts's multiwindow block).
    const fixture = await createMobileFixture();
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: memory-store mutator
    await fixture.store.mutate((state: any) => {
      state.windowSlots = [
        { id: "win-1", profileId: "default" },
        { id: "win-2", profileId: "default" },
      ];
      return state;
    });

    const first = fixture.runtime._mobileManagerForTest();
    const second = fixture.runtime._mobileManagerForTest();
    expect(second).toBe(first);
    expect(fixture.store.getState().windowSlots).toHaveLength(2);
  });

  test("a second process over the same data dir never reaches a runtime at all", async () => {
    // Matrix item 2. This one cannot be exercised by running code here: it is decided in
    // electron/main.ts, before any runtime exists, by Electron's own single-instance lock — and a
    // test that imported main.ts would boot the app. So it is asserted at the source level, which
    // is honest about being a structural check rather than a behavioural one, and still fails if
    // somebody removes the lock or decouples it from the data directory.
    //
    // Two properties, and the second matters as much as the first: the lock has to be REQUESTED,
    // and it has to be scoped per data directory. Electron keys the lock on `app.name`, so without
    // the rename a `--data-dir` relaunch would collide with the ordinary instance — two genuinely
    // independent desktops, one of which simply refuses to start.
    const main = readSourceFamily("electron/main.ts", "main-", 8);

    expect(main).toContain("app.requestSingleInstanceLock()");
    expect(main).toMatch(/if \(customDataDir\) \{[\s\S]*?app\.name = `strideterm-\$\{suffix\}`/);
    // And the refusal path: holding no lock must quit rather than continue into bootstrap.
    expect(main).toMatch(/!gotSingleInstanceLock\) \{\s*\n\s*app\.quit\(\);/);
  });

  test("a second runtime over the same data dir is the same installation, not a new identity", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-install-"));
    tempPaths.push(dataDir);

    const first = await createMobileFixture(dataDir);
    const firstIdentity = await mobileIdentityOf(first);
    await first.runtime.stop();

    const second = await createMobileFixture(dataDir);
    fixtures.push(second);
    const secondIdentity = await mobileIdentityOf(second);

    // Same device id AND same public key: the id alone would also be satisfied by a runtime that
    // regenerated its keypair, which would break every existing pairing while still looking
    // correct in the device list.
    expect(secondIdentity.deviceId).toBe(firstIdentity.deviceId);
    expect(secondIdentity.publicKey).toBe(firstIdentity.publicKey);
  });

  test("the runtime identity transition keeps its keys and gives pairing and account enrollment the new namespace", async () => {
    const fixture = await createMobileFixture();
    fixtures.push(fixture);
    const deps = accountDepsCapture.current as {
      identity: { installationId: string; publicKeyBase64Url: string; signChallenge: unknown };
      forgetInstallationCredential: () => Promise<void>;
      writeInstallationBinding: (marker: "bound" | "enrolling" | "none") => Promise<void>;
    } | null;
    expect(deps).toBeTruthy();
    const credentials = await createCredentialStore(path.join(fixture.userDataPath, "credentials.json"), {
      safeStorage: ENCRYPTING_SAFE_STORAGE,
    });
    const oldDeviceId = fixture.runtime._mobileManagerForTest().ownDeviceId as string;
    const oldMobileKey = credentials.getSecret("mobile:desktop-device-private-key");
    await fixture.runtime.setMobileEnabled(true);
    const oldInvitation = (await fixture.runtime.createMobilePairingInvitation({
      profileAllowlist: ["default"],
      capabilities: ["task.control"],
    })) as import("./mobile/mobile-pairing.js").QrPairingPayload;
    await fixture.runtime.cancelMobilePairingInvitation();
    await fixture.runtime.setMobileEnabled(false);
    const oldAccountKey = deps!.identity.signChallenge;
    const oldFingerprintKey = deps!.identity.publicKeyBase64Url;

    // Exercise the runtime's exact callback supplied to AccountManager after server revocation.
    // AccountManager ordering/failure behavior is covered in its own suite; this pins assembly here.
    await deps!.forgetInstallationCredential();
    const persistedCredentials = await createCredentialStore(path.join(fixture.userDataPath, "credentials.json"), {
      safeStorage: ENCRYPTING_SAFE_STORAGE,
    });

    expect(deps!.identity.installationId).not.toBe(oldDeviceId);
    expect(fixture.runtime._mobileManagerForTest().ownDeviceId).toBe(deps!.identity.installationId);
    expect(deps!.identity.publicKeyBase64Url).toBe(oldFingerprintKey);
    expect(deps!.identity.signChallenge).toBe(oldAccountKey);
    expect(persistedCredentials.getSecret("mobile:desktop-device-private-key")).toBe(oldMobileKey);
    expect(persistedCredentials.getSecret("mobile:firebase-refresh-token")).toBe("");
    expect(persistedCredentials.getSecret("mobile:account-binding")).toBe("none");

    // Simulate successful re-enrolment, then verify the actual invitation is built from the
    // replacement id while its pinned desktop public key remains the same.
    await deps!.writeInstallationBinding("bound");
    await fixture.runtime.setMobileEnabled(true);
    const invitation = (await fixture.runtime.createMobilePairingInvitation({
      profileAllowlist: ["default"],
      capabilities: ["task.control"],
    })) as import("./mobile/mobile-pairing.js").QrPairingPayload;
    expect(invitation.desktopDeviceId).toBe(deps!.identity.installationId);
    expect(invitation.desktopPublicKey).toBe(oldInvitation.desktopPublicKey);
    await fixture.runtime.cancelMobilePairingInvitation();
  });

  test("two data dirs are two desktops: different device id and different keypair", async () => {
    const deskA = await createMobileFixture();
    fixtures.push(deskA);
    const deskB = await createMobileFixture();
    fixtures.push(deskB);

    const identityA = await mobileIdentityOf(deskA);
    const identityB = await mobileIdentityOf(deskB);

    expect(identityA.deviceId).not.toBe(identityB.deviceId);
    expect(identityA.publicKey).not.toBe(identityB.publicKey);
    // And the identity really is the data dir's rather than the process's: it lives in the per-dir
    // credential store, which is what makes the previous test's answer stable across restarts.
    await expect(fs.stat(path.join(deskA.userDataPath, "credentials.json"))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(deskB.userDataPath, "credentials.json"))).resolves.toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// The passwordless sign-in, as the RUNTIME wires it
// ---------------------------------------------------------------------------
//
// WHY THIS IS NOT COVERED BY THE BROKER'S OWN SUITE (plan §8, Fáze 2: "Doplnit testy konfigurace i
// runtime wiring; samotné testy izolovaného brokeru tuto chybu nezachytí"). Every failure below is a
// failure of ASSEMBLY, and each one leaves both halves working perfectly on their own:
//
//   - a broker built but never handed to the account manager, so the sign-in is unreachable;
//   - a broker built from a different environment answer than the Firebase configuration, so a dev
//     build brokers through the production host;
//   - a build with no auth-link configuration that falls back to production instead of refusing;
//   - a shutdown that leaves an attempt and its timers behind.
describe("the runtime's passwordless sign-in wiring", () => {
  const fixtures: Awaited<ReturnType<typeof createFixture>>[] = [];

  afterEach(async () => {
    for (const fixture of fixtures.splice(0)) await fixture.runtime.stop();
    vi.unstubAllEnvs();
  });

  /** A demo Firebase project against the Auth emulator, declared `local`. */
  function stubDemoFirebase(): void {
    vi.stubEnv("STRIDETERM_ENV", "local");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "demo-strideterm-runtime");
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099");
    vi.stubEnv("FIREBASE_DATABASE_EMULATOR_HOST", "127.0.0.1:9000");
    vi.stubEnv("FIREBASE_FUNCTIONS_EMULATOR_HOST", "127.0.0.1:5001");
  }

  async function makeSignedDevBootstrap() {
    const seed = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
    const { createPrivateKey, createPublicKey, sign } = await import("node:crypto");
    const privateKey = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
      format: "der",
      type: "pkcs8",
    });
    const publicRaw = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
    const { bootstrapSigningInput, BOOTSTRAP_SCHEMA_VERSION } = await import("./mobile/control-plane-bootstrap.js");
    const payload = {
      schemaVersion: BOOTSTRAP_SCHEMA_VERSION,
      environment: "dev" as const,
      configEpoch: 1,
      issuedAt: Date.now() - 1_000,
      projectId: "strideterm-bootstrap-dev",
      apiKey: "synthetic-bootstrap-key",
      appId: "1:1:web:abc",
      messagingSenderId: "1",
      databaseUrl: "https://strideterm-bootstrap-dev-default-rtdb.europe-west1.firebasedatabase.app",
      functionsBaseUrl: "https://europe-west1-strideterm-bootstrap-dev.cloudfunctions.net",
    };
    return {
      envelope: {
        v: 1 as const,
        keyId: "dev-test",
        payload,
        signature: sign(null, Buffer.from(bootstrapSigningInput(payload)), privateKey).toString("base64"),
      },
      publicRaw,
    };
  }

  function stubDevBootstrap(publicRaw: Uint8Array): void {
    vi.stubEnv("STRIDETERM_ENV", "dev");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "");
    vi.stubEnv("STRIDETERM_BOOTSTRAP_URL", "https://bootstrap.example.test/dev.json");
    vi.stubEnv("STRIDETERM_BOOTSTRAP_TRUST_KEYS", `dev-test=${Buffer.from(publicRaw).toString("base64")}`);
  }

  function stubAuthNetwork(envelope: unknown, options: { failBootstrap?: () => boolean } = {}) {
    const requests: string[] = [];
    const sentEmails: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://bootstrap.example.test/dev.json") {
        if (options.failBootstrap?.()) {
          const cause = Object.assign(new Error("dns failure"), { code: "ENOTFOUND" });
          throw Object.assign(new TypeError("fetch failed"), { cause });
        }
        return Response.json(envelope);
      }
      if (url === "https://auth-dev.strideterm.com/start") {
        return Response.json({ expiresAt: Date.now() + 15 * 60_000 });
      }
      if (url.includes("identitytoolkit.googleapis.com/v1/accounts:sendOobCode")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string };
        sentEmails.push(body.email ?? "");
        return Response.json({ email: body.email ?? "" });
      }
      throw new Error(`Unexpected test network request to ${url}`);
    });
    return { fetchMock, requests, sentEmails };
  }

  async function waitForAccount(fixture: Awaited<ReturnType<typeof createFixture>>, predicate: () => boolean) {
    await vi.waitFor(
      () => {
        if (!predicate())
          throw new Error(
            `Account state did not reach the expected phase: ${JSON.stringify(fixture.runtime.getAccountState())}`,
          );
      },
      { timeout: 3_000, interval: 10 },
    );
  }

  test("the installation session does not hang off the Mobile toggle (source shape)", async () => {
    // THE REGRESSION THIS PINS. `beginInstallationRegistration` authenticates as the INSTALLATION,
    // and the installation's Firebase client used to be born only inside the pairing transport's
    // lazy `createClient` — which is reached on the transport's first real use, i.e. when somebody
    // turns Mobile ON. So registering a computer with Mobile off found `installationRestClient`
    // null, threw a BARE `Error`, and `codeOf` answered `unknown`: the one code the UI has no
    // sentence for, on the one screen where the person is waiting to be told what to do.
    //
    // A source check because the failure lives in a wiring decision rather than in a branch: what
    // went wrong was WHERE the client was constructed, and a behavioural test would need a live
    // emulator plus an owner session to reach the token at all.
    const source = readSourceFamily("electron/backend/runtime.ts", "runtime-", 66);
    // One construction site, reachable without the transport.
    expect(source).toMatch(/const ensureInstallationRestClient = \(config: MobileFirebaseConfig\)/);
    expect(source.match(/createMobileFirebaseRestClient\(\{/g) ?? []).toHaveLength(1);
    // The transport shares it rather than owning it.
    expect(source).toMatch(/createClient: \(config: MobileFirebaseConfig\) => ensureInstallationRestClient\(config\)/);
    // And the refusal is a mapped code, never a bare Error.
    expect(source).toMatch(/throw new AccountCallableError\("not-configured", 0\)/);
    expect(source).not.toContain('throw new Error("the mobile control plane is not configured")');
  });

  test("starts the claims listener when the shared installation client is first created", async () => {
    const source = readSourceFamily("electron/backend/runtime.ts", "runtime-", 66);
    // Text positions only mean something inside one file.
    const client = await fs.readFile("electron/backend/runtime-installation-client.ts", "utf8");
    const clientConstruction = client.indexOf("installationRestClient ??= createMobileFirebaseRestClient({");
    const listenerKick = client.indexOf("startInstallationTokenRefresh?.();");
    expect(clientConstruction).toBeGreaterThan(-1);
    expect(listenerKick).toBeGreaterThan(clientConstruction);
    const runtime = await fs.readFile("electron/backend/runtime.ts", "utf8");
    const clientCreated = runtime.indexOf("createRuntimeInstallationClient({");
    const listenerCreated = runtime.indexOf("createRuntimeAccount({");
    expect(clientCreated).toBeGreaterThan(-1);
    expect(listenerCreated).toBeGreaterThan(clientCreated);
    const account = await fs.readFile("electron/backend/runtime-account.ts", "utf8");
    expect(account).toContain("startInstallationTokenRefresh = () => {");
    // The listener is not constructed at runtime startup, so an unused desktop does not sign in.
    expect(source).toContain(
      "let installationTokenRefresh: ReturnType<typeof createInstallationTokenRefreshListener> | null = null;",
    );
  });

  test("a build with no auth-link configuration refuses a NEW sign-in and nothing else", async () => {
    // A local build gets no broker unless it names one, and it must NOT fall back to prod: a test
    // address brokered through the real host is how one ends up in a real account.
    stubDemoFirebase();
    const fixture = await createFixture();
    fixtures.push(fixture);

    expect(fixture.runtime.getAccountState().signInAvailable).toBe(false);
    await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth");
    await waitForAccount(
      fixture,
      () => fixture.runtime.getAccountState().signInUnavailableReason === "local-origin-missing",
    );
    expect(fixture.runtime.getAccountState().auth).toBeUndefined();
  });

  test("with an explicit dev origin the broker exists and the manager can reach it", async () => {
    stubDemoFirebase();
    // Keep both remote calls deterministically offline. Relying on an unused loopback port can be
    // affected by local proxies or a service that later binds that port, which turns this wiring test
    // into an environment-dependent integration test.
    vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:9");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);

      expect(fixture.runtime.getAccountState().signInAvailable).toBe(true);
      // The broker is unreachable, so the attempt falls back to manual-only; Firebase is unreachable
      // too, so the send has an UNKNOWN result (F03) — and an unknown result keeps the attempt open, so
      // this resolves rather than rejecting. What is being asserted is that the attempt EXISTS: the
      // pinned address, `manualOnly` and `sendOutcome: "unknown"` are all only reachable if the broker
      // was built AND handed to the account manager. `auth-unavailable`, or no attempt at all, would
      // mean the wiring itself was missing.
      await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "owner@example.test");
      const auth = fixture.runtime.getAccountState().auth;
      expect(auth?.email).toBe("owner@example.test");
      expect(auth?.manualOnly).toBe(true);
      expect(auth?.sendOutcome).toBe("unknown");
      expect(auth?.sendsUsed).toBe(1);
      expect(fetchMock).toHaveBeenCalled();
      expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("http://127.0.0.1:9/"))).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a build with no Firebase configuration at all has the whole feature absent", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    expect(fixture.runtime.getAccountState().phase).toBe("unconfigured");
    expect(fixture.runtime.getAccountState().signInAvailable).toBe(false);
  });

  // -------------------------------------------------------------------------
  // F11 — the environment is declared, and one answer serves every party
  // -------------------------------------------------------------------------
  //
  // WHY THESE ARE RUNTIME TESTS AND NOT RESOLVER TESTS. The follow-up says so in as many words:
  // "Samotné testy resolveru nestačí." Each failure below is a failure of ASSEMBLY — the resolver
  // answering one thing and the broker being built for another — and the resolver's own suite cannot
  // see it. What makes them observable is `authEnvironment` and `signInUnavailableReason` in the
  // broadcast state: exactly one of the two is present, and it says which backend a sign-in would
  // reach or which of four operator problems is in the way.
  test("an isolated data directory alone no longer chooses the dev environment, or any other", async () => {
    // THE WHOLE OF F11, PLUS PLAN §3.1's STRENGTHENING. `bootstrapEnvironmentFor` used to
    // short-circuit to `dev` whenever `STRIDETERM_DATA_DIR` was set — which `dev.ps1` always sets, and
    // which `--data-dir` sets for a second PRODUCTION instance. So a production build with separate
    // state had no broker at all (`dev-origin-missing`), and a desktop pointed at qa still chose the
    // dev broker. It is now stricter still: `runtime.ts` is Electron-agnostic and never applies the
    // launcher's build default itself (that is `electron/main.ts`'s job — see bootstrap-trust.ts),
    // so with NOTHING declaring an environment at all, a data directory does not produce a guess of
    // ANY kind — not `dev`, not `production` — it produces `unresolved`, and a new sign-in refuses.
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-prod");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
    vi.stubEnv("STRIDETERM_DATA_DIR", "/some/isolated/place");
    const fixture = await createFixture();
    fixtures.push(fixture);

    const state = fixture.runtime.getAccountState();
    expect(state.signInAvailable).toBe(false);
    expect(state.authEnvironment).toBeUndefined();
    expect(state.signInUnavailableReason).toBe("environment-unresolved");
  });

  test("a DECLARED environment wins over the project id, for all four of them", async () => {
    for (const [declared, projectId] of [
      ["dev", "strideterm-mobile-prod"],
      ["qa", "strideterm-mobile-prod"],
      ["prod", "strideterm-mobile-prod"],
      // local + a real-looking project id is ITS OWN contradiction (plan §3.1), so local needs a
      // demo- project here — unlike dev/qa/prod, which never look at the project id's spelling.
      ["local", "demo-strideterm-runtime"],
    ] as const) {
      vi.unstubAllEnvs();
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", projectId);
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
      vi.stubEnv("STRIDETERM_DATA_DIR", "/some/isolated/place");
      vi.stubEnv("STRIDETERM_ENV", declared);
      // A local build still has to name its own broker; dev/qa/prod all have fixed origins now.
      if (declared === "local") vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://localhost:8788");
      // And the WHOLE Emulator Suite (follow-up 2026-09-11, item 1): a local build with any emulator
      // missing is not configured at all, rather than configured with a cloud fallback for that service.
      if (declared === "local") {
        vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099");
        vi.stubEnv("FIREBASE_DATABASE_EMULATOR_HOST", "127.0.0.1:9000");
        vi.stubEnv("FIREBASE_FUNCTIONS_EMULATOR_HOST", "127.0.0.1:5001");
      }
      const fixture = await createFixture();
      fixtures.push(fixture);
      const state = fixture.runtime.getAccountState();
      expect(state.authEnvironment, declared).toBe(declared);
      expect(state.signInAvailable, declared).toBe(true);
    }
  });

  test("a CONTRADICTORY declaration blocks a new sign-in and does not fall back to prod", async () => {
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-prod");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
    vi.stubEnv("STRIDETERM_ENV", "stage");
    const fixture = await createFixture();
    fixtures.push(fixture);

    const state = fixture.runtime.getAccountState();
    expect(state.signInAvailable).toBe(false);
    expect(state.signInUnavailableReason).toBe("environment-unresolved");
    expect(state.authEnvironment).toBeUndefined();
    await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth");
    await waitForAccount(fixture, () => fixture.runtime.getAccountState().onlineBootstrap?.phase === "failed");
    expect(fixture.runtime.getAccountState().auth).toBeUndefined();
  });

  test("a local build with a missing origin names THAT as the reason, not the environment", async () => {
    // Four operator problems, four codes. Before this the page had one sentence for all of them.
    stubDemoFirebase();
    const fixture = await createFixture();
    fixtures.push(fixture);
    await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth");
    await waitForAccount(fixture, () => fixture.runtime.getAccountState().phase === "signed-out");
    expect(fixture.runtime.getAccountState().signInUnavailableReason).toBe("local-origin-missing");
  });

  test("a fresh production desktop does not contact bootstrap or Firebase at startup", async () => {
    vi.stubEnv("STRIDETERM_ENV", "prod");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected startup network request");
    });
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fixture.runtime.getAccountState().phase).toBe("signed-out");
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a fresh desktop does not fetch at startup; duplicate submits send one email", async () => {
    const { envelope, publicRaw } = await makeSignedDevBootstrap();
    stubDevBootstrap(publicRaw);
    const { fetchMock, requests, sentEmails } = stubAuthNetwork(envelope);
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fixture.runtime.getAccountState()).toMatchObject({ phase: "signed-out", signInAvailable: true });

      await fixture.runtime.accountBeginSignIn("owner@example.test", "enrol", undefined, "window-a");
      // Simulate a double click while bootstrap is still in flight.
      await fixture.runtime.accountBeginSignIn("owner@example.test", "enrol", undefined, "window-a");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "owner@example.test");
      expect(requests.filter((url) => url === "https://bootstrap.example.test/dev.json")).toHaveLength(1);
      expect(requests.filter((url) => url.includes("/accounts:sendOobCode"))).toHaveLength(1);
      expect(sentEmails).toEqual(["owner@example.test"]);
      expect(
        JSON.parse(await fs.readFile(path.join(fixture.userDataPath, "control-plane-bootstrap.json"), "utf8")),
      ).toMatchObject({ envelope, highestSeenEpoch: 1 });
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("an invalid email is rejected before bootstrap or Firebase network calls", async () => {
    const { envelope } = await makeSignedDevBootstrap();
    const { fetchMock, requests } = stubAuthNetwork(envelope);
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);
      await expect(
        fixture.runtime.accountBeginSignIn("not-an-address", "enrol", undefined, "window-a"),
      ).rejects.toMatchObject({ code: "invalid-email" });
      expect(requests).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a failed bootstrap keeps the intent and retry continues sign-in once", async () => {
    const { envelope, publicRaw } = await makeSignedDevBootstrap();
    stubDevBootstrap(publicRaw);
    let fail = true;
    const { fetchMock, requests, sentEmails } = stubAuthNetwork(envelope, { failBootstrap: () => fail });
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);
      await fixture.runtime.accountBeginSignIn("owner@example.test", "enrol-with-trial", undefined, "window-a");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().onlineBootstrap?.phase === "failed");
      expect(fixture.runtime.getAccountState().onlineBootstrap).toMatchObject({
        phase: "failed",
        purpose: "sign-in",
        error: { category: "dns", code: "ENOTFOUND" },
      });
      expect(sentEmails).toHaveLength(0);

      fail = false;
      await fixture.runtime.accountRetryOnlineBootstrap("window-a");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "owner@example.test");
      expect(requests.filter((url) => url === "https://bootstrap.example.test/dev.json")).toHaveLength(2);
      expect(sentEmails).toEqual(["owner@example.test"]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a valid cached config remains usable after a failed refresh", async () => {
    const { envelope, publicRaw } = await makeSignedDevBootstrap();
    stubDevBootstrap(publicRaw);
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bootstrap-cache-"));
    tempPaths.push(dataDir);
    await fs.writeFile(
      path.join(dataDir, "control-plane-bootstrap.json"),
      JSON.stringify({ envelope, highestSeenEpoch: 1, acceptedAt: Date.now() }),
      "utf8",
    );
    const { fetchMock, requests, sentEmails } = stubAuthNetwork(envelope, { failBootstrap: () => true });
    try {
      const fixture = await createFixture({ dataDir });
      fixtures.push(fixture);
      expect(fetchMock).not.toHaveBeenCalled();
      await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth", undefined, "window-a");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "owner@example.test");
      expect(fixture.runtime.getAccountState().onlineBootstrap).toMatchObject({
        phase: "cache-warning",
        purpose: "sign-in",
        error: { category: "dns", code: "ENOTFOUND" },
      });
      expect(requests.filter((url) => url === "https://bootstrap.example.test/dev.json")).toHaveLength(1);
      expect(sentEmails).toEqual(["owner@example.test"]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("runtime shutdown fences a late bootstrap response from sending email", async () => {
    const { envelope, publicRaw } = await makeSignedDevBootstrap();
    stubDevBootstrap(publicRaw);
    let resolveBootstrap!: (response: Response) => void;
    let notifyBootstrapStarted!: () => void;
    const bootstrapStarted = new Promise<void>((resolve) => (notifyBootstrapStarted = resolve));
    const requests: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://bootstrap.example.test/dev.json") {
        notifyBootstrapStarted();
        return new Promise<Response>((resolve) => (resolveBootstrap = resolve));
      }
      throw new Error(`Unexpected test network request to ${url}`);
    });
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);
      await fixture.runtime.accountBeginSignIn("owner@example.test", "enrol", undefined, "window-a");
      await bootstrapStarted;
      await fixture.runtime.stop();
      resolveBootstrap(Response.json(envelope));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(requests).toEqual(["https://bootstrap.example.test/dev.json"]);
      expect(fixture.runtime.getAccountState().auth).toBeUndefined();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a cancelled old fetch cannot send mail after a newer intent starts", async () => {
    const { envelope, publicRaw } = await makeSignedDevBootstrap();
    stubDevBootstrap(publicRaw);
    let bootstrapCalls = 0;
    const requests: string[] = [];
    const sentEmails: string[] = [];
    let resolveFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => (resolveFirst = resolve));
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://bootstrap.example.test/dev.json") {
        bootstrapCalls++;
        if (bootstrapCalls === 1) {
          resolveFirst();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("cancelled"), { name: "AbortError" })),
              { once: true },
            );
          });
        }
        return Response.json(envelope);
      }
      if (url === "https://auth-dev.strideterm.com/start")
        return Response.json({ expiresAt: Date.now() + 15 * 60_000 });
      if (url.includes("identitytoolkit.googleapis.com/v1/accounts:sendOobCode")) {
        sentEmails.push((JSON.parse(String(init?.body ?? "{}")) as { email?: string }).email ?? "");
        return Response.json({ email: sentEmails.at(-1) });
      }
      throw new Error(`Unexpected test network request to ${url}`);
    });
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);
      await fixture.runtime.accountBeginSignIn("old@example.test", "enrol", undefined, "window-a");
      await firstStarted;
      await fixture.runtime.accountCancelOnlineBootstrap();
      await fixture.runtime.accountBeginSignIn("new@example.test", "enrol", undefined, "window-a");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "new@example.test");
      expect(bootstrapCalls).toBe(2);
      expect(sentEmails).toEqual(["new@example.test"]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("an unresolved environment does not fall back to the compiled production bootstrap", async () => {
    vi.stubEnv("STRIDETERM_ENV", "stage");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not reach prod"));
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);
      await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth", undefined, "window-a");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().onlineBootstrap?.phase === "failed");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fixture.runtime.getAccountState().onlineBootstrap).toMatchObject({
        phase: "failed",
        purpose: "sign-in",
        error: { category: "verification", code: "ENVIRONMENT_UNRESOLVED" },
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a positive binding marker activates cached online services on startup without minting a new uid", async () => {
    const { envelope, publicRaw } = await makeSignedDevBootstrap();
    stubDevBootstrap(publicRaw);
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bootstrap-bound-"));
    tempPaths.push(dataDir);
    await fs.writeFile(
      path.join(dataDir, "control-plane-bootstrap.json"),
      JSON.stringify({ envelope, highestSeenEpoch: 1, acceptedAt: Date.now() }),
      "utf8",
    );
    const credentials = {
      version: 1,
      secrets: {
        "mobile:account-binding": {
          value: `plain:${Buffer.from("bound").toString("base64")}`,
          updatedAt: new Date().toISOString(),
        },
      },
    };
    await fs.writeFile(path.join(dataDir, "credentials.json"), JSON.stringify(credentials), "utf8");
    const { fetchMock, requests } = stubAuthNetwork(envelope);
    try {
      const fixture = await createFixture({ dataDir });
      fixtures.push(fixture);
      await waitForAccount(fixture, () => requests.some((url) => url === "https://bootstrap.example.test/dev.json"));
      expect(requests.filter((url) => url === "https://bootstrap.example.test/dev.json")).toHaveLength(1);
      expect(requests.some((url) => url.includes("accounts:signUp"))).toBe(false);
      expect(fetchMock.mock.calls.some(([input]) => String(input).includes("accounts:signUp"))).toBe(false);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a signed bootstrap cannot choose the environment; it is checked against it", async () => {
    // F11's precedence, at the level of assembly. The envelope is fetched from a URL that the trust
    // set for ONE environment names, so letting the document declare which environment it is for
    // would make that check circular: the environment decides which trust set and which URL, and the
    // envelope then decides the project, the database and the callable base WITHIN it.
    //
    // The envelope is written straight into the state directory rather than served over a stubbed
    // fetch, because that is the path the runtime actually takes at start-up (`currentVerified()`)
    // and a fetch this fixture does not wire would have made the assertion vacuous. Its signature is
    // valid and its key is in the build's trust set — so `prod` in a `dev` build is refused for its
    // ENVIRONMENT and nothing else, which is the check under test.
    const seed = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
    const { createPrivateKey, createPublicKey, sign } = await import("node:crypto");
    const privateKey = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
      format: "der",
      type: "pkcs8",
    });
    const publicRaw = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
    const { bootstrapSigningInput, BOOTSTRAP_SCHEMA_VERSION } = await import("./mobile/control-plane-bootstrap.js");
    const payload = {
      schemaVersion: BOOTSTRAP_SCHEMA_VERSION,
      environment: "prod" as const,
      configEpoch: 9,
      issuedAt: Date.now() - 60_000,
      projectId: "strideterm-mobile-prod",
      apiKey: "AIza-somebody-elses",
      appId: "1:1:android:abc",
      messagingSenderId: "1",
      databaseUrl: "https://strideterm-mobile-prod.europe-west1.firebasedatabase.app",
      functionsBaseUrl: "https://europe-west1-strideterm-mobile-prod.cloudfunctions.net",
    };
    const envelope = {
      v: 1 as const,
      keyId: "k1",
      payload,
      signature: sign(null, Buffer.from(bootstrapSigningInput(payload)), privateKey).toString("base64"),
    };
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bootstrap-env-"));
    await fs.writeFile(
      path.join(dataDir, "control-plane-bootstrap.json"),
      JSON.stringify({ highestSeenEpoch: 9, envelope }),
      "utf8",
    );

    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-dev");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
    vi.stubEnv("STRIDETERM_ENV", "dev");
    // Only `local`/`dev` may be given a trust key from the environment, which is why this test
    // declares dev — `qa`, hardened identically to `prod` (plan §3.2), ignores it entirely and the
    // envelope below could not be accepted for any reason at all.
    vi.stubEnv("STRIDETERM_BOOTSTRAP_TRUST_KEYS", `k1=${publicRaw.toString("base64")}`);
    const fixture = await createFixture({ dataDir });
    fixtures.push(fixture);

    // The DECLARED environment stands, and the broker is dev's.
    expect(fixture.runtime.getAccountState().authEnvironment).toBe("dev");
    expect(fixture.runtime.getAccountState().signInAvailable).toBe(true);

    // THE POSITIVE CONTROL, without which the assertion above proves only that nothing was read: the
    // same envelope, declared `prod`, IS accepted by a prod build — so what refused it here was the
    // environment check and not a broken signature or an unreadable file.
    //
    // A SEPARATE data directory, deliberately (plan §3.3): re-declaring a different environment over
    // the SAME data directory is now its own refusal (see the "data directory is bound" describe
    // block below), and reusing `dataDir` here would test that refusal instead of the environment
    // check this positive control exists for.
    const secondDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bootstrap-env-"));
    await fs.writeFile(
      path.join(secondDataDir, "control-plane-bootstrap.json"),
      JSON.stringify({ highestSeenEpoch: 9, envelope }),
      "utf8",
    );
    vi.stubEnv("STRIDETERM_ENV", "prod");
    const accepting = await createFixture({ dataDir: secondDataDir });
    fixtures.push(accepting);
    expect(accepting.runtime.getAccountState().authEnvironment).toBe("prod");
  });

  // -------------------------------------------------------------------------
  // Plan §3.3 — a data directory is bound to the environment it was FIRST used for
  // -------------------------------------------------------------------------
  //
  // `bootstrap-client.ts` persists a rollback epoch floor under the data directory, and this file's
  // own `MOBILE_FIREBASE_REFRESH_TOKEN_REF` keeps the mobile Auth refresh token in the SAME
  // directory's credential store, both under fixed, environment-free keys. Before this, re-declaring
  // `STRIDETERM_ENV` over an already-used directory silently inherited whichever environment had used
  // it last — the exact thing plan §8 Phase D's "Změna prostředí nad existujícím datovým adresářem"
  // row requires refused.
  describe("a data directory is bound to the environment it was first used for", () => {
    test("switching the declared environment over an existing data directory is refused, not adopted", async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-env-binding-"));
      tempPaths.push(dataDir);

      vi.stubEnv("STRIDETERM_ENV", "local");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "demo-strideterm-runtime");
      vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099");
      vi.stubEnv("FIREBASE_DATABASE_EMULATOR_HOST", "127.0.0.1:9000");
      vi.stubEnv("FIREBASE_FUNCTIONS_EMULATOR_HOST", "127.0.0.1:5001");
      vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:8788");
      const local = await createFixture({ dataDir });
      await local.runtime.stop();
      expect(local.runtime.getAccountState().signInAvailable).toBe(true);

      // THE SAME DIRECTORY, declared `dev` this time — a personal test against real servers, nothing
      // like the emulator-only build the directory was first used for.
      vi.unstubAllEnvs();
      vi.stubEnv("STRIDETERM_ENV", "dev");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-dev");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
      const dev = await createFixture({ dataDir });
      fixtures.push(dev);

      const state = dev.runtime.getAccountState();
      expect(state.signInAvailable).toBe(false);
      expect(state.signInUnavailableReason).toBe("environment-mismatch");
      expect(state.authEnvironment).toBeUndefined();
      // THE WHOLE FEATURE IS ABSENT, not merely sign-in: a config the mismatch refused never reaches
      // the transport, so nothing here could have read the `local` epoch floor or written a `dev`
      // refresh token into a slot `local` might read on its next restart.
      expect(state.phase).toBe("unconfigured");
      const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not reach any service"));
      try {
        await dev.runtime.accountBeginSignIn("owner@example.test", "reauth");
        await waitForAccount(dev, () => dev.runtime.getAccountState().onlineBootstrap?.phase === "failed");
        expect(dev.runtime.getAccountState().auth).toBeUndefined();
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }

      // THE BINDING DOES NOT MOVE. A mismatched launch must not itself become the new binding, or a
      // second mismatched declaration would look like agreement with the first.
      const binding = JSON.parse(await fs.readFile(path.join(dataDir, "mobile-environment.json"), "utf8"));
      expect(binding).toEqual({ environment: "local" });
    });

    test("restarting under the SAME declared environment is unaffected", async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-env-binding-"));
      tempPaths.push(dataDir);

      vi.stubEnv("STRIDETERM_ENV", "qa");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-qa");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
      const first = await createFixture({ dataDir });
      await first.runtime.stop();
      expect(first.runtime.getAccountState().authEnvironment).toBe("qa");

      const second = await createFixture({ dataDir });
      fixtures.push(second);
      expect(second.runtime.getAccountState().authEnvironment).toBe("qa");
      expect(second.runtime.getAccountState().signInAvailable).toBe(true);
    });

    test("a fresh data directory is not a mismatch — it binds on first use", async () => {
      vi.stubEnv("STRIDETERM_ENV", "prod");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-prod");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
      const fixture = await createFixture();
      fixtures.push(fixture);
      expect(fixture.runtime.getAccountState().signInUnavailableReason).not.toBe("environment-mismatch");
      const binding = JSON.parse(await fs.readFile(path.join(fixture.userDataPath, "mobile-environment.json"), "utf8"));
      expect(binding).toEqual({ environment: "prod" });
    });

    test("an UNRESOLVED declaration neither binds nor is compared against an existing binding", async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-env-binding-"));
      tempPaths.push(dataDir);

      vi.stubEnv("STRIDETERM_ENV", "local");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "demo-strideterm-runtime");
      vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099");
      vi.stubEnv("FIREBASE_DATABASE_EMULATOR_HOST", "127.0.0.1:9000");
      vi.stubEnv("FIREBASE_FUNCTIONS_EMULATOR_HOST", "127.0.0.1:5001");
      vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:8788");
      const local = await createFixture({ dataDir });
      await local.runtime.stop();

      // No `STRIDETERM_ENV` at all this time — `bootstrapEnvironmentFor` answers `unresolved`, which
      // already refuses a new sign-in on its own (see the F11 block above) and must not ALSO be
      // treated as a foreign-environment mismatch against the `local` binding recorded above. The
      // Firebase project id/key are kept set (matching "an isolated data directory alone no longer
      // chooses the dev environment" above) so the refusal is `environment-unresolved` and not merely
      // `not-configured`.
      vi.unstubAllEnvs();
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-prod");
      vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
      const unresolved = await createFixture({ dataDir });
      fixtures.push(unresolved);
      expect(unresolved.runtime.getAccountState().signInUnavailableReason).toBe("environment-unresolved");

      // AND THE BINDING IS UNTOUCHED: a later, correctly declared `local` restart still matches.
      const binding = JSON.parse(await fs.readFile(path.join(dataDir, "mobile-environment.json"), "utf8"));
      expect(binding).toEqual({ environment: "local" });
    });
  });

  test("qa plus emulator hosts blocks a NEW sign-in before any mail could be sent (R06)", async () => {
    // The documented qa procedure, run in a console that still carries configuration A's emulator
    // variables. The old resolver dropped the hosts and kept going; this one refuses the
    // configuration whole, and the page says which of the operator problems it is.
    vi.stubEnv("STRIDETERM_ENV", "qa");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-qa");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099");
    vi.stubEnv("FIREBASE_DATABASE_EMULATOR_HOST", "127.0.0.1:9000");
    vi.stubEnv("FIREBASE_FUNCTIONS_EMULATOR_HOST", "127.0.0.1:5001");
    const fixture = await createFixture();
    fixtures.push(fixture);

    const state = fixture.runtime.getAccountState();
    expect(state.signInAvailable).toBe(false);
    expect(state.signInUnavailableReason).toBe("environment-contradiction");
    expect(state.authEnvironment).toBeUndefined();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not reach any service"));
    try {
      await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth");
      await waitForAccount(fixture, () => fixture.runtime.getAccountState().onlineBootstrap?.phase === "failed");
      expect(fixture.runtime.getAccountState().auth).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("qa plus an explicit plain-HTTP database URL is the same refusal", async () => {
    vi.stubEnv("STRIDETERM_ENV", "qa");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-qa");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_DATABASE_URL", "http://127.0.0.1:9000?ns=strideterm-mobile-qa-default-rtdb");
    const fixture = await createFixture();
    fixtures.push(fixture);
    expect(fixture.runtime.getAccountState().signInAvailable).toBe(false);
    expect(fixture.runtime.getAccountState().signInUnavailableReason).toBe("environment-contradiction");
  });

  test("an EMULATOR-shaped origin is refused outside a local build", async () => {
    // The local override is not consulted at all outside local, so a qa build cannot be pointed at a
    // loopback broker — and the state says the environment it actually resolved to rather than
    // pretending the variable had an effect.
    vi.stubEnv("STRIDETERM_ENV", "qa");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "strideterm-mobile-qa");
    vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_API_KEY", "AIza-not-a-real-key");
    vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:8788");
    const fixture = await createFixture();
    fixtures.push(fixture);
    expect(fixture.runtime.getAccountState().authEnvironment).toBe("qa");
  });

  test("the sign-in surface is on the runtime, and the password surface is gone from it", async () => {
    // The IPC layer is thin by design, so a method that never reached the runtime is a channel that
    // answers `undefined is not a function` at run time rather than at compile time.
    const fixture = await createFixture();
    fixtures.push(fixture);
    const runtime = fixture.runtime as unknown as Record<string, unknown>;
    for (const method of [
      "accountBeginSignIn",
      "accountConfirmSignIn",
      "accountResendSignIn",
      "accountCancelSignIn",
      "accountSubmitSignInLink",
      "accountChangeLoginEmail",
      "accountClearPendingEmailChange",
    ]) {
      expect(typeof runtime[method], method).toBe("function");
    }
    for (const removed of [
      "accountSignUp",
      "accountSignIn",
      "accountReauthenticate",
      "accountResendVerification",
      "accountRefreshVerification",
      "accountSendPasswordReset",
    ]) {
      expect(runtime[removed], removed).toBeUndefined();
    }
  });

  test("closing the window that STARTED the sign-in cancels it; closing another does not", async () => {
    // Plan §8, Fáze 3. Every window renders the same attempt, but only the one that started it is the
    // one whose closing means "never mind" — the link may be open on a phone at that very moment.
    stubDemoFirebase();
    vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:9");
    const fixture = await createFixture();
    fixtures.push(fixture);

    // The broker is unreachable, so the attempt falls back to manual-only and the send has an unknown
    // result; what is being tested is the OWNERSHIP bookkeeping, recorded before either happens.
    await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth", undefined, "window-a");
    await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "owner@example.test");
    await fixture.runtime.removeWindowSlot("window-b");
    // The other window's close did not end the attempt.
    expect(fixture.runtime.getAccountState().auth?.email).toBe("owner@example.test");
    await fixture.runtime.removeWindowSlot("window-a");
    expect(fixture.runtime.getAccountState().auth).toBeUndefined();
  });

  test("closing the owning PANEL keeps a link that is still waiting (F09)", async () => {
    // THE FLOW ASKS THE PERSON TO LEAVE, AND LEAVING MUST NOT END IT. The link is in a mail client:
    // reading it means closing the Settings dialog or switching to another of its tabs, and both
    // unmount the account panel. Ending the attempt here therefore cancelled the sign-in as a direct
    // consequence of the user doing the one thing the flow requires — and because a cancel is not an
    // error, the desktop then showed an empty form and said nothing, while the link they went on to
    // open was confirmed at a broker with nothing left on this side to claim it.
    //
    // What the panel's close still does is release the RETENTION and every in-flight operation. That
    // was always the half of F09 that mattered, and it is safe to keep the attempt alongside it
    // because an attempt cannot become a credential unaided: the payload lands in
    // `awaiting-confirmation` and waits for a press on this desktop.
    stubDemoFirebase();
    vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:9");
    const fixture = await createFixture();
    fixtures.push(fixture);

    await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth", undefined, "window-a");
    await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "owner@example.test");
    // The panel in the OTHER window closes. Every window renders this attempt; only one owns it.
    fixture.runtime.accountReleaseSignInFlow("window-b");
    expect(fixture.runtime.getAccountState().auth?.email).toBe("owner@example.test");
    // A release with no window at all — a remote or unidentifiable caller — is a no-op too.
    fixture.runtime.accountReleaseSignInFlow(undefined);
    expect(fixture.runtime.getAccountState().auth?.email).toBe("owner@example.test");
    // AND THE OWNER'S OWN PANEL CLOSING LEAVES IT WAITING. This is the assertion that inverted.
    fixture.runtime.accountReleaseSignInFlow("window-a");
    expect(fixture.runtime.getAccountState().auth?.email).toBe("owner@example.test");

    // A CANCEL IS STILL A CANCEL. The person pressing the button is a different act from the dialog
    // going away, and only one of the two means "never mind".
    fixture.runtime.accountCancelSignIn();
    expect(fixture.runtime.getAccountState().auth).toBeUndefined();
  });

  test("the panel can be closed and reopened repeatedly without losing the attempt", async () => {
    // The realistic shape of the journey: open Settings, ask for a link, close Settings, read mail,
    // come back. Possibly twice, because the message took eight minutes to arrive and the person
    // checked early. None of it may cost the attempt.
    stubDemoFirebase();
    vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:9");
    const fixture = await createFixture();
    fixtures.push(fixture);

    await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth", undefined, "window-a");
    await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "owner@example.test");
    for (let visit = 0; visit < 3; visit++) {
      fixture.runtime.accountReleaseSignInFlow("window-a");
      expect(fixture.runtime.getAccountState().auth?.email).toBe("owner@example.test");
    }
    // The ownership is NOT consumed while the link is still waiting, which is what makes the third
    // close behave like the first. Consuming it would leave later closes unable to release the
    // retention the eventual confirmation creates.

    // A NEW attempt supersedes the old one, exactly as before, and closing the panel keeps THAT one.
    await fixture.runtime.accountBeginSignIn("someone@example.test", "reauth", undefined, "window-a");
    await waitForAccount(fixture, () => fixture.runtime.getAccountState().auth?.email === "someone@example.test");
    expect(fixture.runtime.getAccountState().auth?.email).toBe("someone@example.test");
    fixture.runtime.accountReleaseSignInFlow("window-a");
    expect(fixture.runtime.getAccountState().auth?.email).toBe("someone@example.test");

    // With nothing in flight, a release is harmless and the ownership is then consumed.
    fixture.runtime.accountCancelSignIn();
    fixture.runtime.accountReleaseSignInFlow("window-a");
    expect(fixture.runtime.getAccountState().auth).toBeUndefined();
  });

  test("shutting down clears the pending flow and its timers", async () => {
    stubDemoFirebase();
    vi.stubEnv("STRIDETERM_MOBILE_AUTHLINK_ORIGIN", "http://127.0.0.1:9");
    const fixture = await createFixture();
    // Deliberately NOT pushed onto `fixtures`: this test stops it itself.
    await fixture.runtime.accountBeginSignIn("owner@example.test", "reauth").catch(() => {});
    await fixture.runtime.stop();
    expect(fixture.runtime.getAccountState().auth).toBeUndefined();
  });
});
