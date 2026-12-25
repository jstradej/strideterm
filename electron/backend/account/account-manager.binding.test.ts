// The account manager's flows, against fakes: no network, no Firebase project, no Electron.
//
// The cases worth having are the ones where doing the obvious thing is wrong: signing out a machine
// that still has somebody's phone attached, deleting an account on a proof that is an hour old, and
// handing a checkout URL to a renderer.
//
// SIGNING IN HERE IS THE REAL PASSWORDLESS FLOW, not a shortcut. `signIn()` below drives the actual
// `EmailSignInBroker` — with a fake fetch standing in for the Worker and a deterministic id
// generator — and finishes it the way the manual fallback does, by handing the manager a link. That
// keeps every test in this file honest about the thing it is exercising: there is no way to obtain an
// owner session except through a redeemed link, and the tests do not have one either.
import { describe, expect, test, vi } from "vitest";
import { AccountManager } from "./account-manager.js";
import { type SignInPurpose } from "./email-signin-broker.js";
import type { InstallationBindingMarker, InstallationBindingState } from "./account-binding.js";
import { AccountAuthError, type AccountClient, type OwnerSession } from "./account-client.js";
import { AccountCallableError, createAccountTransport, type AccountTransport } from "./account-transport.js";
import type { AccountOverview } from "../mobile/mobile-schemas.js";
import type { MobileFirebaseConfig } from "../mobile/mobile-firebase-config.js";
import { logSpy } from "../../../test/helpers/account-manager-mocks.js";
import {
  heldAnswer,
  fakes,
  AUTHLINK,
  ownerSession,
  overview,
  NOW,
  makeBroker,
  IDENTITY,
  FIRST_ATTEMPT_ID,
  signIn,
} from "../../../test/helpers/account-manager-harness.js";

vi.mock("../logger.js", async () => (await import("../../../test/helpers/account-manager-mocks.js")).mockLogger());

/**
 * Holds ONE fake's next answer and says when the operation arrived at it. Resolving with `undefined`
 * hands back the fixture's own answer (and runs its side effects — "the server now lists the machine").
 */
function holdNext<T>(fake: ReturnType<typeof vi.fn>): {
  entered: Promise<void>;
  resolve: (value?: T) => void;
  reject: (reason: unknown) => void;
} {
  const entry = heldAnswer<void>();
  const answer = heldAnswer<T | undefined>();
  const original = fake.getMockImplementation();
  fake.mockImplementationOnce(async (...args: unknown[]) => {
    entry.resolve(undefined);
    const value = await answer.promise;
    const fromFixture = original ? await (original as (...inner: unknown[]) => Promise<unknown>)(...args) : undefined;
    return value ?? fromFixture;
  });
  return { entered: entry.promise, resolve: answer.resolve, reject: answer.reject };
}

/** Starts a sign-in and presents the link for the attempt at `index`, without confirming it. */
async function presentLink(
  fixture: ReturnType<typeof fakes>,
  purpose: SignInPurpose,
  index: number,
  options: { email?: string; offerId?: string } = {},
): Promise<void> {
  await fixture.manager.beginEmailSignIn(options.email ?? "owner@example.test", purpose, options.offerId);
  fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[index]}&oobCode=OOB-CODE`);
}

/**
 * What a machine restarted with this marker shows, when the server cannot be asked: the real
 * `restoreFromInstallation` path, over a transport whose overview read fails on the network.
 */
async function afterRestart(binding: { value: InstallationBindingState }): Promise<boolean> {
  const restarted = fakes({ binding: { value: binding.value }, overview: new AccountCallableError("network", 0) });
  await restarted.manager.restoreFromInstallation();
  return restarted.manager.state().installationRegistered;
}

describe("a late registration answer does not overwrite a newer binding (S01)", () => {
  test("an OLD refusal landing after a NEWER flow was bound leaves `bound` in place", async () => {
    // Two owners who both start unregistered. A's registration is held; A is cancelled; B — a different
    // person — signs in and registers this machine, which is now `bound`. Then A's answer arrives, and
    // it is a refusal. The refusal is A's result and nobody else's: the marker stays `bound`, because
    // `none` is the one value that lets a rejected refresh token be answered with a brand-new identity.
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, writes };
    const fixture = fakes({ enrolled: false, binding });
    const complete = fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>;
    const gate = holdNext<unknown>(complete);
    await presentLink(fixture, "enrol", 0);
    const flowA = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    fixture.manager.cancelEmailSignIn();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "enrol", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();
    expect(binding.value).toBe("bound");
    expect(fixture.manager.state().installationRegistered).toBe(true);
    const overviewReadsBefore = (fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>).mock.calls.length;
    const writesBeforeLate = writes.length;

    gate.resolve({ status: "refused", errorReason: { reason: "installation-limit" } });
    // A's own result is A's refusal — reported to A's caller, and to nobody's shared state.
    expect(await flowA).toMatchObject({ code: "installation-limit" });
    expect(binding.value).toBe("bound");
    // Nothing after B's `bound` but the re-read's own `bound`: the late `none` was never written.
    expect(writes.slice(writesBeforeLate)).toEqual(["bound"]);
    expect(fixture.manager.state().installationRegistered).toBe(true);
    // The safe determination: the server was asked again, after both answers.
    expect((fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      overviewReadsBefore + 1,
    );
    // And a restart reads the marker the newer authority wrote.
    expect(await afterRestart(binding)).toBe(true);
    // The late refusal did not become the page's error either: nothing the person is looking at failed.
    expect(fixture.manager.state().lastError).toBeUndefined();
  });

  test("an OLD success landing after a sign-out does not put `bound` back", async () => {
    // The registration the server performed is real, and the credential that performed it is gone: the
    // person signed this machine out in between. Locally the right answer stays `none` — a new identity
    // is exactly what this machine should mint next — and the late success is not allowed to say
    // otherwise. The re-read that would settle it fails the way it does after a sign-out, and that
    // failure changes nothing.
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, writes };
    const forgotten: number[] = [];
    const fixture = fakes({
      enrolled: false,
      binding,
      forgetInstallationCredential: async () => void forgotten.push(1),
    });
    const complete = fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>;
    const gate = holdNext<unknown>(complete);
    await presentLink(fixture, "enrol", 0);
    const flowA = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    fixture.manager.cancelEmailSignIn();
    await fixture.manager.signOutInstallation({ disconnect: false });
    expect(forgotten).toEqual([1]);
    expect(binding.value).toBe("none");
    // After a sign-out the installation credential is gone, and an overview read answers accordingly.
    (fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>).mockRejectedValue(
      new AccountCallableError("not-bound-to-an-account", 403),
    );

    gate.resolve(undefined);
    expect(await flowA).toMatchObject({ code: "sign-in-superseded" });
    expect(binding.value).toBe("none");
    expect(writes.at(-1)).toBe("none");
    expect(fixture.manager.state().installationRegistered).toBe(false);
    expect(await afterRestart(binding)).toBe(false);
    // The attempt to re-read was made, and its failure was not the page's problem.
    expect(fixture.transport.getAccountOverview).toHaveBeenCalled();
    expect(fixture.manager.state().lastError).toBeUndefined();
    expect(fixture.manager.state().busy).toBe(false);
  });

  test("an OLD success landing after a newer REVOCATION stays revoked: the re-read confirms `none`", async () => {
    // The revocation arrives as an overview that no longer lists this machine — applied after A's request
    // went out. A's late success is withheld, and the re-read, which also does not list the machine,
    // is what the marker follows. The old answer never becomes the page's state.
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, writes };
    const fixture = fakes({ enrolled: false, binding });
    const gate = holdNext<unknown>(fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>);
    await presentLink(fixture, "enrol", 0);
    const flowA = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    // From here the server answers every overview with "this machine is not listed".
    (fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...overview(),
      installations: [],
    });
    await fixture.manager.refreshOverview();
    expect(writes.at(-1)).toBe("none");
    const writesBeforeLate = writes.length;

    gate.resolve(undefined);
    expect(await flowA).toMatchObject({ code: "sign-in-superseded" });
    expect(writes.slice(writesBeforeLate)).toEqual(["none"]);
    expect(binding.value).toBe("none");
    expect(fixture.manager.state().installationRegistered).toBe(false);
    expect(await afterRestart(binding)).toBe(false);
  });

  test("a cancel with NOTHING after it still records the registration the server performed", async () => {
    // The other half of the rule, kept from R01: a cancel moves no revision. What the server did is
    // written, and survives a restart.
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, writes };
    const fixture = fakes({ enrolled: false, binding });
    const gate = holdNext<unknown>(fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>);
    await presentLink(fixture, "enrol-with-trial", 0);
    const flowA = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    gate.resolve(undefined);
    expect(await flowA).toMatchObject({ code: "sign-in-superseded" });
    expect(binding.value).toBe("bound");
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(fixture.transport.startTrial).not.toHaveBeenCalled();
    expect(await afterRestart(binding)).toBe(true);
  });

  test("an OLD success landing after a newer overview said `none` is settled by a re-read, not by the old answer", async () => {
    // The ambiguous order: an overview that was issued before the registration completed on the server
    // and applied after — it said "not listed" — beside a registration answer that says "registered".
    // Neither is written over the other; the server is asked once more, now, and that answer wins.
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, writes };
    const fixture = fakes({ enrolled: false, binding });
    const gate = holdNext<unknown>(fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>);
    await presentLink(fixture, "enrol", 0);
    const flowA = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    // A newer authoritative read, applied while A's answer is still out: the server does not list
    // this machine yet (in the fixture, the server "performs" the registration when the gate opens).
    await fixture.manager.refreshOverview();
    expect(writes.at(-1)).toBe("none");
    const writesBeforeLate = writes.length;

    gate.resolve(undefined);
    await flowA;
    // The old answer itself wrote nothing; the re-read it triggered found the machine listed.
    expect(writes.slice(writesBeforeLate)).toEqual(["bound"]);
    expect(binding.value).toBe("bound");
    expect(fixture.manager.state().installationRegistered).toBe(true);
  });

  test("the withheld answer is logged with the operation and the codes, and nothing personal", async () => {
    const binding = { value: "none" as InstallationBindingState, writes: [] as InstallationBindingMarker[] };
    const fixture = fakes({ enrolled: false, binding });
    const gate = holdNext<unknown>(fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>);
    await presentLink(fixture, "enrol", 0);
    const flowA = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "enrol", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();
    logSpy.warn.mockClear();
    gate.resolve({ status: "refused", errorReason: { reason: "installation-limit" } });
    await flowA;

    const withheld = logSpy.warn.mock.calls.find(([message]) => String(message).includes("newer binding"));
    expect(withheld).toBeDefined();
    expect(withheld![1]).toMatchObject({ operation: "enrol-installation", answer: "refused", scopeAlive: false });
    const everything = JSON.stringify(logSpy.warn.mock.calls);
    expect(everything).not.toContain("example.test");
    expect(everything).not.toContain("owner-b");
    expect(everything).not.toContain("id-token");
    expect(everything).not.toContain("idem-");
    // And the operation's own failure line names the fixed code the person would have seen.
    const failed = logSpy.warn.mock.calls.find(([message]) =>
      String(message).includes("email-sign-in-complete failed"),
    );
    expect(failed![1]).toMatchObject({ code: "installation-limit", abandoned: true });
  });
});

/**
 * Holds the next `count` answers of one fake, each released with an EXPLICIT value. `holdNext` cannot be
 * stacked: its fallback is `getMockImplementation()`, which in vitest is the queued once-implementation —
 * the previous gate — and it is awaited whatever the gate was released with, so a second gate waits on
 * the first. Calls past `count` fall through to the fake's own implementation.
 */
function holdReads<T>(
  fake: ReturnType<typeof vi.fn>,
  count: number,
): { entered: Promise<void>; resolve: (value: T) => void; reject: (reason: unknown) => void }[] {
  const original = fake.getMockImplementation() as ((...args: unknown[]) => Promise<unknown>) | undefined;
  const gates = Array.from({ length: count }, () => ({ entry: heldAnswer<void>(), answer: heldAnswer<T>() }));
  let calls = 0;
  fake.mockImplementation(async (...args: unknown[]) => {
    const index = calls++;
    if (index >= count) return original ? original(...args) : undefined;
    gates[index].entry.resolve(undefined);
    return gates[index].answer.promise;
  });
  return gates.map((gate) => ({
    entered: gate.entry.promise,
    resolve: gate.answer.resolve,
    reject: gate.answer.reject,
  }));
}

describe("a late start-up answer does not erase a newer binding (T01)", () => {
  /**
   * The runtime does not await `restoreFromInstallation()`, so the start-up overview read runs beside
   * whatever the person does first. Here that is a registration, and the start-up read answers AFTER it
   * — the two orders of the review's scenario: its refusal (`not-bound-to-an-account`, the answer for a
   * machine that was not bound when the read was issued), and its success with an overview that does not
   * list the machine yet. Both are answers about the machine this WAS. Each lands while the
   * registration's own re-read is still out.
   *
   * WHAT THE SIGN-IN'S OWN READ DID decides which rule catches the late answer. When it APPLIED (the
   * server did not list the machine yet), the start-up read has been overtaken by a newer read and the
   * request ordering alone (R01) marks it stale. When it FAILED — swallowed by `afterOwnerReady`, nothing
   * applied — the start-up read is the only read ever applied-or-not, and ONLY the operation fence (the
   * registration's `bound` written since the read was issued, T01) stands between the refusal and the
   * catch. The second shape is the one the fence exists for, and the test of it fails without the fence.
   */
  async function startupBesideARegistration(ownerReadAnswer: "lists nothing" | "fails" = "lists nothing"): Promise<{
    fixture: ReturnType<typeof fakes>;
    binding: { value: InstallationBindingState; writes: InstallationBindingMarker[] };
    restore: Promise<void>;
    startupRead: ReturnType<typeof holdReads<AccountOverview>>[number];
    reRead: ReturnType<typeof holdReads<AccountOverview>>[number];
    flow: Promise<unknown>;
    writesBeforeLate: number;
  }> {
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, writes };
    const fixture = fakes({ enrolled: false, binding });
    const read = fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>;
    // Three reads, held in the order they are issued: the start-up read, the sign-in's own read
    // (`afterOwnerReady`, answered at once — the server has not enrolled the machine yet, so it does not
    // list it) and the registration's confirming re-read.
    const [startupRead, ownerRead, reRead] = holdReads<AccountOverview>(read, 3);
    const restore = fixture.manager.restoreFromInstallation();
    await startupRead.entered;
    expect(binding.value).toBe("none");

    await presentLink(fixture, "enrol", 0);
    const flow = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await ownerRead.entered;
    if (ownerReadAnswer === "lists nothing") ownerRead.resolve({ ...overview(), installations: [] });
    else ownerRead.reject(new AccountAuthError("network", "the identity service could not be reached."));
    await reRead.entered;
    // The server has enrolled the machine and the marker says so; only the confirming re-read is out.
    expect(binding.value).toBe("bound");
    expect(fixture.manager.state().installationRegistered).toBe(true);
    return { fixture, binding, restore, startupRead, reRead, flow, writesBeforeLate: writes.length };
  }

  test("the start-up read's late `not-bound-to-an-account` leaves the registration, the overview and the marker alone", async () => {
    // Before the fix this refusal reached `restoreFromInstallation`'s catch, which wrote `overview = null`
    // and `none` without asking whether anything had happened since the read went out. The marker is
    // the guard that keeps a rejected refresh token from minting a new identity, so this was not display.
    const { fixture, binding, restore, startupRead, reRead, flow, writesBeforeLate } =
      await startupBesideARegistration();
    logSpy.info.mockClear();
    startupRead.reject(new AccountCallableError("not-bound-to-an-account", 403));
    await restore;
    expect(binding.value).toBe("bound");
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(binding.writes.slice(writesBeforeLate)).toEqual([]);
    // Logged as what it is, with counters and codes and nothing personal.
    const withheld = logSpy.info.mock.calls.find(([message]) => String(message).includes("overview read failed after"));
    expect(withheld).toBeDefined();
    expect(withheld![1]).toMatchObject({ code: "not-bound-to-an-account" });
    expect(JSON.stringify(logSpy.info.mock.calls)).not.toContain("example.test");

    reRead.resolve(overview());
    await flow;
    expect(binding.writes.slice(writesBeforeLate)).toEqual(["bound"]);
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(fixture.manager.state().overview?.installations.some((row) => row.installationId === "inst-1")).toBe(true);
    expect(fixture.manager.state().lastError).toBeUndefined();
    expect(fixture.manager.state().busy).toBe(false);
    // A restart with the backend unreachable still knows the machine is enrolled.
    expect(await afterRestart(binding)).toBe(true);
  });

  test("with the sign-in's own read FAILED, only the registration's write stands between the refusal and the catch", async () => {
    // Nothing has been APPLIED since the start-up read went out: the sign-in's read failed and was
    // swallowed, so `overviewApplied` still names no read and the R01 check alone would let the refusal
    // through. What marks it stale is the `bound` the registration wrote after the read was issued (T01).
    const { fixture, binding, restore, startupRead, reRead, flow, writesBeforeLate } =
      await startupBesideARegistration("fails");
    logSpy.info.mockClear();
    startupRead.reject(new AccountCallableError("not-bound-to-an-account", 403));
    await restore;
    expect(binding.value).toBe("bound");
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(binding.writes.slice(writesBeforeLate)).toEqual([]);
    const withheld = logSpy.info.mock.calls.find(([message]) => String(message).includes("overview read failed after"));
    expect(withheld).toBeDefined();
    expect(withheld![1]).toMatchObject({ code: "not-bound-to-an-account", sentUnderRevision: 0, currentRevision: 1 });

    reRead.resolve(overview());
    await flow;
    expect(binding.writes.slice(writesBeforeLate)).toEqual(["bound"]);
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(fixture.manager.state().lastError).toBeUndefined();
    expect(await afterRestart(binding)).toBe(true);
  });

  test("the start-up read's late SUCCESS with an overview that predates the registration is not applied either", async () => {
    // The successful half of the same race: an overview issued before the server enrolled the machine
    // does not list it, and applying it after the registration's `bound` wrote `none` — through the
    // shared path, which ordered reads only against other reads.
    const { fixture, binding, restore, startupRead, reRead, flow, writesBeforeLate } =
      await startupBesideARegistration();
    logSpy.info.mockClear();
    startupRead.resolve({ ...overview(), installations: [] });
    await restore;
    expect(binding.value).toBe("bound");
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(binding.writes.slice(writesBeforeLate)).toEqual([]);
    expect(
      logSpy.info.mock.calls.find(([message]) => String(message).includes("overview answered after a newer binding")),
    ).toBeDefined();

    reRead.resolve(overview());
    await flow;
    expect(binding.writes.slice(writesBeforeLate)).toEqual(["bound"]);
    expect(fixture.manager.state().overview?.installations.some((row) => row.installationId === "inst-1")).toBe(true);
    expect(await afterRestart(binding)).toBe(true);
  });

  test("two reads answering in the order they were issued both apply: a read's own answer fences nothing", async () => {
    // The rule must not throw away the second of two in-order answers. A start-up read and a refresh
    // are out together; the start-up read answers first and applies; the refresh's answer, issued beside
    // it under the same revision, is the newer truth and is applied too.
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "bound" as InstallationBindingState, writes };
    const fixture = fakes({ binding });
    const read = fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>;
    const [first, second] = holdReads<AccountOverview>(read, 2);
    const restore = fixture.manager.restoreFromInstallation();
    await first.entered;
    const refresh = fixture.manager.refreshOverview();
    await second.entered;
    first.resolve(overview());
    await restore;
    expect(fixture.manager.state().overview?.installations.some((row) => row.installationId === "inst-1")).toBe(true);
    // The server revoked the machine between the two answers: the second read carries that, and wins.
    second.resolve({ ...overview(), installations: [] });
    await refresh;
    expect(binding.value).toBe("none");
    expect(fixture.manager.state().installationRegistered).toBe(false);
    expect(writes).toEqual(["bound", "none"]);
  });

  test("the ordinary start-up refusal on a fresh install still writes `none`", async () => {
    // Nothing newer happened: the refusal is the newest answer, and it is the one thing allowed to write
    // `none` for a machine no build ever wrote a marker for (G13).
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "absent" as InstallationBindingState, writes };
    const fixture = fakes({ binding, overview: new AccountCallableError("not-bound-to-an-account", 403) });
    await fixture.manager.restoreFromInstallation();
    expect(binding.value).toBe("none");
    expect(writes).toEqual(["none"]);
    expect(fixture.manager.state().installationRegistered).toBe(false);
  });
});

describe("the operation's abort reaches the callable transport (S02)", () => {
  /** A callable endpoint that answers by name, counts what it was asked, and never needs a network. */
  function callableEndpoint(options: { installationTokens: () => Promise<string> }) {
    const sent: { name: string; signal: AbortSignal | undefined }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const name = new URL(url).pathname.split("/").pop() ?? "";
      sent.push({ name, signal: init?.signal ?? undefined });
      const result =
        name === "getAccountOverview"
          ? { ...overview(), installations: [] }
          : name === "ensureAccount"
            ? { status: "created", supportReference: "STR-1-ABCDEFGHJKMN", claimsChanged: true }
            : name === "beginInstallationRegistration"
              ? { challengeId: "chal-1", transcript: "strideterm-installation:chal-1", expiresAt: NOW + 300_000 }
              : { status: "registered", installationId: "inst-1", claimsChanged: true };
      return new Response(JSON.stringify({ result }), { status: 200, headers: { "content-type": "application/json" } });
    };
    return { sent, fetchImpl, installationTokens: options.installationTokens };
  }

  // A REAL-shaped project id: the URL helpers refuse a cloud endpoint for a `demo-` project without
  // emulators (follow-up 2026-09-11, item 1), and this fixture exercises the real cloud transport.
  const CONFIG: MobileFirebaseConfig = {
    projectId: "fixture-strideterm",
    apiKey: "test-api-key",
    functionsRegion: "europe-west1",
    emulators: null,
    databaseUrl: "https://fixture-strideterm.europe-west1.firebasedatabase.app",
  };

  test("a cancel while the transport waits for the installation token: the mutation is never sent", async () => {
    // THE REAL TRANSPORT, not the fake port: the gap is between the manager's guard and the fetch, and
    // only the real `createAccountTransport` has that gap. The installation token is held on the ask
    // that `beginInstallationRegistration` makes; the sign-in's own overview read gets its token at once.
    let installationAsks = 0;
    const heldToken = heldAnswer<string>();
    const endpoint = callableEndpoint({
      installationTokens: () => {
        installationAsks += 1;
        return installationAsks === 1 ? Promise.resolve("installation-token") : heldToken.promise;
      },
    });
    const clock = { now: NOW };
    const client: AccountClient = {
      startEmailSignIn: vi.fn(async () => {}),
      completeEmailSignIn: vi.fn(async () => ownerSession()),
      refresh: vi.fn(async (current) => current),
      requestLoginEmailChange: vi.fn(async () => {}),
      lookup: vi.fn(async (current) => ({ uid: current.uid, email: current.email, emailVerified: true })),
    };
    const { broker } = makeBroker(client, () => clock.now);
    const manager: AccountManager = new AccountManager({
      client,
      broker,
      identity: IDENTITY,
      openExternal: async () => {},
      now: () => clock.now,
      billingHosts: () => [],
      transport: createAccountTransport({
        config: CONFIG,
        fetchImpl: endpoint.fetchImpl,
        tokenFor: (kind, signal) =>
          kind === "owner" ? manager.tokenFor("owner", signal) : endpoint.installationTokens(),
      }),
    });
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    await manager.confirmEmailSignIn();
    expect(endpoint.sent.map((call) => call.name)).toEqual(["getAccountOverview"]);

    const enrolling = manager.enrolThisInstallation().catch((error: unknown) => error);
    // `ensureAccount` went out as the owner; the challenge leg is now waiting for its installation token.
    await vi.waitFor(() => expect(installationAsks).toBe(2));
    expect(endpoint.sent.map((call) => call.name)).toEqual(["getAccountOverview", "ensureAccount"]);

    manager.cancelEmailSignIn();
    heldToken.resolve("installation-token");
    expect(await enrolling).toMatchObject({ code: "sign-in-superseded" });
    // ZERO new mutation requests after the token arrived — the whole of the finding.
    expect(endpoint.sent.map((call) => call.name)).toEqual(["getAccountOverview", "ensureAccount"]);
    expect(manager.state().busy).toBe(false);
  });

  test("a request already in flight is handed the operation's signal, and a cancel aborts it", async () => {
    // The other half: what WAS sent is abandoned with the operation. The fetch records the signal it
    // was given; the cancel fires it; the outcome is `aborted` — kept as unknown, shown as superseded.
    let sentSignal: AbortSignal | undefined;
    let requests = 0;
    const clock = { now: NOW };
    const client: AccountClient = {
      startEmailSignIn: vi.fn(async () => {}),
      completeEmailSignIn: vi.fn(async () => ownerSession()),
      refresh: vi.fn(async (current) => current),
      requestLoginEmailChange: vi.fn(async () => {}),
      lookup: vi.fn(async (current) => ({ uid: current.uid, email: current.email, emailVerified: true })),
    };
    const { broker } = makeBroker(client, () => clock.now);
    const manager = new AccountManager({
      client,
      broker,
      identity: IDENTITY,
      openExternal: async () => {},
      now: () => clock.now,
      billingHosts: () => [],
      transport: createAccountTransport({
        config: CONFIG,
        fetchImpl: (_url, init) => {
          requests += 1;
          // The sign-in's overview read is the first request and is answered so the flow can finish.
          if (requests === 1) {
            return Promise.resolve(
              new Response(JSON.stringify({ result: overview() }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          sentSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
        tokenFor: async () => "owner-token",
      }),
    });
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    await manager.confirmEmailSignIn();

    sentSignal = undefined;
    const trial = manager.startTrial().catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentSignal).toBeDefined());
    expect(sentSignal!.aborted).toBe(false);
    manager.cancelEmailSignIn();
    expect(sentSignal!.aborted).toBe(true);
    expect(await trial).toMatchObject({ code: "sign-in-superseded" });
    expect(manager.state().busy).toBe(false);
  });

  test("an aborted mutation keeps its key and request for the retry, like a lost answer", async () => {
    // Abort is not a rollback: the request may have reached the server. The next attempt is the SAME
    // request under the SAME key, so the server can recognise it.
    let n = 0;
    const fixture = fakes({ newIdempotencyKey: () => `idem-${++n}` });
    const startTrial = fixture.transport.startTrial as ReturnType<typeof vi.fn>;
    startTrial.mockRejectedValueOnce(new AccountCallableError("aborted", 0));
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.startTrial()).rejects.toMatchObject({ code: "sign-in-superseded" });
    await fixture.manager.startTrial();
    const keys = startTrial.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual(["idem-1", "idem-1"]);
  });

  test("`tokenFor` refuses an operation whose scope ended during the owner refresh", async () => {
    const clock = { now: NOW };
    const fixture = fakes({ clock, session: ownerSession({ expiresAt: NOW + 30_000 }) });
    const refresh = fixture.client.refresh as ReturnType<typeof vi.fn>;
    const gate = holdNext<OwnerSession>(refresh);
    await signIn(fixture.manager, "reauth");
    const controller = new AbortController();
    const asking = fixture.manager.tokenFor("owner", controller.signal).catch((error: unknown) => error);
    await gate.entered;
    controller.abort();
    gate.resolve(undefined);
    expect(await asking).toMatchObject({ code: "sign-in-superseded" });
    // The session itself is intact — the refusal was about the asker, not the owner.
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");
  });
});

describe("an old operation's cleanup releases only its own owner session (S03)", () => {
  test("a held email-change SUCCESS landing after a new reauth leaves the new session, its timer and its view alone", async () => {
    vi.useFakeTimers();
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const changing = fixture.manager.requestLoginEmailChange("new@example.test").catch((error: unknown) => error);
    await gate.entered;

    fixture.manager.cancelEmailSignIn();
    // A DIFFERENT person signs in now.
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test", authenticatedAt: NOW }),
    );
    await presentLink(fixture, "reauth", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();
    expect(fixture.manager.state().ownerEmail).toBe("b@example.test");

    gate.resolve(undefined);
    // The old operation's result is its own: the request was sent and answered, so it resolves.
    expect(await changing).toBeUndefined();
    // The new owner session is still here...
    expect(fixture.manager.state().ownerEmail).toBe("b@example.test");
    expect(fixture.manager.state().needsRecentAuth).toBe(false);
    // ...the note about the OTHER account's address is not shown beside this one...
    expect(fixture.manager.state().pendingEmailChange).toBeUndefined();
    // ...and its retention timer is still armed: the old cleanup used to clear it. Four minutes in the
    // session is still here; at the five-minute window it ends, by the timer the NEW sign-in armed.
    clock.now += 4 * 60_000;
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(fixture.manager.state().ownerEmail).toBe("b@example.test");
    clock.now += 60_001;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    vi.useRealTimers();
  });

  test("a held email-change FAILURE landing after a new reauth does the same", async () => {
    const fixture = fakes();
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const changing = fixture.manager.requestLoginEmailChange("new@example.test").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "reauth", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();

    gate.reject(new AccountAuthError("network", "the identity service could not be reached."));
    // Its own failure, reported to its own caller.
    expect(await changing).toMatchObject({ code: "network" });
    expect(fixture.manager.state().ownerEmail).toBe("b@example.test");
    expect(fixture.manager.state().needsRecentAuth).toBe(false);
    // The old operation's failure is not the new person's error.
    expect(fixture.manager.state().lastError).toBeUndefined();
    expect(fixture.manager.state().pendingEmailChange).toBeUndefined();
  });

  test("a held email-change SUCCESS landing after a new owner's own request leaves that owner's pending address alone", async () => {
    // The plan's own sentence: a late answer "must not change the pending address of another flow".
    // A's request is held; B signs in, asks for THEIR change and gets it noted; A's answer arrives last.
    const fixture = fakes();
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const changing = fixture.manager.requestLoginEmailChange("a-new@example.test").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();

    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "reauth", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();
    await fixture.manager.requestLoginEmailChange("b-new@example.test");
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("b-new@example.test");

    gate.resolve(undefined);
    expect(await changing).toBeUndefined();
    // B's note is the one still on file, with nobody signed in and with B signed in again.
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("b-new@example.test");
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "reauth", 2, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("b-new@example.test");
    expect(fixture.manager.state().lastError).toBeUndefined();
  });

  test("the person who is signed in writes their own note over an older account's", async () => {
    // The guard above keeps a NEWER flow's note; it must not freeze an OLD one. B asked earlier and left;
    // A is signed in now and asks — A's request is the newest fact and the page shows it.
    const fixture = fakes();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "change-email", 0, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();
    await fixture.manager.requestLoginEmailChange("b-new@example.test");
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("b-new@example.test");

    await presentLink(fixture, "change-email", 1);
    await fixture.manager.confirmEmailSignIn();
    await fixture.manager.requestLoginEmailChange("a-new@example.test");
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("a-new@example.test");
  });

  test("the note about a sent change is shown beside the account it was for, and beside nobody", async () => {
    // Firebase HAS sent the message, so the fact is kept; it is shown when that person (or nobody) is on
    // the page, and hidden while somebody else is.
    const fixture = fakes();
    await signIn(fixture.manager, "change-email");
    await fixture.manager.requestLoginEmailChange("new@example.test");
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("new@example.test");

    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "reauth", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();
    expect(fixture.manager.state().pendingEmailChange).toBeUndefined();

    fixture.manager.releaseOwnerSession();
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("new@example.test");

    await presentLink(fixture, "reauth", 2);
    await fixture.manager.confirmEmailSignIn();
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("new@example.test");
  });

  test("a held delete-account answer landing after a new sign-in leaves the new session alone", async () => {
    const fixture = fakes();
    const remove = fixture.transport.deleteAccount as ReturnType<typeof vi.fn>;
    const gate = holdNext<unknown>(remove);
    await signIn(fixture.manager, "delete-account");
    const deleting = fixture.manager.deleteAccount("DELETE MY ACCOUNT").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "reauth", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();

    gate.resolve(undefined);
    // The deletion the server accepted is the old operation's own result.
    expect(await deleting).toEqual({ providerCancellationRequired: true });
    expect(fixture.manager.state().ownerEmail).toBe("b@example.test");
    expect(fixture.manager.state().needsRecentAuth).toBe(false);
    await expect(fixture.manager.openBillingPortal()).resolves.toBeUndefined();
  });

  test("the ordinary case is unchanged: the operation that took the session releases it", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "change-email");
    await fixture.manager.requestLoginEmailChange("new@example.test");
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    await presentLink(fixture, "delete-account", 1);
    await fixture.manager.confirmEmailSignIn();
    await fixture.manager.deleteAccount("DELETE MY ACCOUNT");
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
  });
});

describe("two login-address changes of one account are ordered by request, not by answer (T02)", () => {
  test("a held FIRST request answering after a newer request of the SAME account leaves the newer address pending", async () => {
    // The S03 guard kept a different account's note; the same account asking twice had no order at all.
    // A for "first@" is held; B for "second@" is asked under the same session and noted; then A answers.
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const first = fixture.manager.requestLoginEmailChange("first@example.test").catch((error: unknown) => error);
    await gate.entered;
    clock.now += 1_000;
    await fixture.manager.requestLoginEmailChange("second@example.test");
    expect(fixture.manager.state().pendingEmailChange).toMatchObject({
      email: "second@example.test",
      requestedAt: NOW + 1_000,
    });
    logSpy.info.mockClear();

    gate.resolve(undefined);
    expect(await first).toBeUndefined();
    // The newer ask is what the page shows — and when it was asked, not when the network answered.
    expect(fixture.manager.state().pendingEmailChange).toMatchObject({
      email: "second@example.test",
      requestedAt: NOW + 1_000,
    });
    expect(fixture.manager.state().lastError).toBeUndefined();
    const late = logSpy.info.mock.calls.find(([message]) => String(message).includes("newer pending note alone"));
    expect(late).toBeDefined();
    expect(late![1]).toMatchObject({
      operation: "change-login-email",
      sameAccount: true,
      sentUnderSequence: 1,
      settledSequence: 2,
    });
    expect(JSON.stringify(logSpy.info.mock.calls)).not.toContain("example.test");
  });

  test("the same with a new reauth of the SAME account in between: the newer address, the new session and its retention stay", async () => {
    vi.useFakeTimers();
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const first = fixture.manager.requestLoginEmailChange("first@example.test").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();

    // The SAME person signs in again and asks for a different address.
    clock.now += 30_000;
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ authenticatedAt: clock.now }),
    );
    await presentLink(fixture, "reauth", 1);
    await fixture.manager.confirmEmailSignIn();
    await fixture.manager.requestLoginEmailChange("second@example.test");
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("second@example.test");
    // That request released its own session, as it should. A THIRD sign-in opens a retention that the
    // still-outstanding first request must leave alone when it finally answers.
    clock.now += 30_000;
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ authenticatedAt: clock.now }),
    );
    await presentLink(fixture, "reauth", 2);
    await fixture.manager.confirmEmailSignIn();
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");
    expect(fixture.manager.state().needsRecentAuth).toBe(false);

    gate.resolve(undefined);
    expect(await first).toBeUndefined();
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("second@example.test");
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");
    expect(fixture.manager.state().needsRecentAuth).toBe(false);
    expect(fixture.manager.state().lastError).toBeUndefined();
    // The retention the reauth opened is untouched by the old operation, and ends on its own clock.
    clock.now += 4 * 60_000;
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");
    clock.now += 60_001;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("second@example.test");
    vi.useRealTimers();
  });

  test("a held FAILURE of the first request does not disturb the second's note, and is its own error only", async () => {
    const fixture = fakes();
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const first = fixture.manager.requestLoginEmailChange("first@example.test").catch((error: unknown) => error);
    await gate.entered;
    await fixture.manager.requestLoginEmailChange("second@example.test");
    gate.reject(new AccountAuthError("network", "the identity service could not be reached."));
    expect(await first).toMatchObject({ code: "network" });
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("second@example.test");
  });

  test("a note the person cleared is not put back by a request that was still out", async () => {
    const fixture = fakes();
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const first = fixture.manager.requestLoginEmailChange("first@example.test").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.clearPendingEmailChange();
    gate.resolve(undefined);
    expect(await first).toBeUndefined();
    expect(fixture.manager.state().pendingEmailChange).toBeUndefined();
    // The next request is newer than the clear, and is noted.
    await presentLink(fixture, "change-email", 1);
    await fixture.manager.confirmEmailSignIn();
    await fixture.manager.requestLoginEmailChange("third@example.test");
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("third@example.test");
  });

  test("a sign-out is a clear too: a request still out does not write the address back beside nobody", async () => {
    // `state()` shows a note beside nobody, because it is the one fact about the last account the person
    // still has to act on — which is exactly why a machine that signed out must not grow one from a
    // request that was in flight when it did.
    const fixture = fakes();
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const first = fixture.manager.requestLoginEmailChange("first@example.test").catch((error: unknown) => error);
    await gate.entered;
    await fixture.manager.signOutInstallation({ disconnect: true });
    expect(fixture.manager.state().pendingEmailChange).toBeUndefined();
    gate.resolve(undefined);
    expect(await first).toBeUndefined();
    expect(fixture.manager.state().pendingEmailChange).toBeUndefined();
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().lastError).toBeUndefined();
  });

  test("a dispose is a clear too: a request still out does not write a note into the next configuration", async () => {
    const fixture = fakes();
    const request = fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>;
    const gate = holdNext<void>(request);
    await signIn(fixture.manager, "change-email");
    const first = fixture.manager.requestLoginEmailChange("first@example.test").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.dispose();
    gate.resolve(undefined);
    await first;
    expect(fixture.manager.state().pendingEmailChange).toBeUndefined();
  });

  test("the ordinary order is unchanged: the later request's answer writes the note", async () => {
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    await signIn(fixture.manager, "change-email");
    await fixture.manager.requestLoginEmailChange("first@example.test");
    expect(fixture.manager.state().pendingEmailChange).toMatchObject({ email: "first@example.test", requestedAt: NOW });
    clock.now += 1_000;
    await presentLink(fixture, "change-email", 1);
    await fixture.manager.confirmEmailSignIn();
    await fixture.manager.requestLoginEmailChange("second@example.test");
    expect(fixture.manager.state().pendingEmailChange).toMatchObject({
      email: "second@example.test",
      requestedAt: NOW + 1_000,
    });
  });
});

describe("a mutation's answer releases only the record it was sent for (S04)", () => {
  function countingKeys(): () => string {
    let n = 0;
    return () => `idem-${++n}`;
  }

  // I3: billing's pending-mutation record is keyed by this desktop's INSTALLATION, not by whichever
  // owner happens to be signed in — a checkout must survive an owner switch mid-flight rather than
  // being torn down by it, since the server itself authorizes the request the same way either way.
  // That is a real behavior change from before I3: `checkout` used to be keyed by `owner.uid`, so a
  // newer owner's sign-in was a DIFFERENT principal and abandoned A's pending record outright: these
  // two cases now go through the ordinary "resolve the old one first" path (S03/S04) instead, exactly
  // like two offers asked for by the same, never-switched principal already do (see "checkout A → lost
  // answer → checkout B" above) — an owner switch in the middle changes nothing about that.
  test("A pending → newer B signs in on the SAME installation → A's late success settles first → B goes out under its own key", async () => {
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const create = fixture.transport.createCheckout as ReturnType<typeof vi.fn>;
    const gateA = heldAnswer<unknown>();
    create.mockImplementationOnce(() => gateA.promise);
    create.mockImplementationOnce(async () => ({
      status: "ready",
      checkoutUrl: "https://checkout.example/offer-b",
      intentId: "int-b",
    }));
    await signIn(fixture.manager, "reauth");
    const checkoutA = fixture.manager.openCheckout("offer-a").catch((error: unknown) => error);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    fixture.manager.cancelEmailSignIn();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "reauth", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();

    // B asks for a different offer while A's answer is still unknown: `mutate` re-sends A's own
    // request first (sharing A's still-outstanding send, per S04) before B's is ever attempted.
    const checkoutB = fixture.manager.openCheckout("offer-b");
    await Promise.resolve();
    expect(create).toHaveBeenCalledTimes(1);

    gateA.resolve({ status: "ready", checkoutUrl: "https://checkout.example/offer-a", intentId: "int-a" });
    // The mutation itself settles as A's (the pending record is released, never repeated for B) —
    // but A's OWN operation is the one the owner switch abandoned (R01), so A's own call sees that,
    // not a checkout URL that scope no longer owns opening.
    expect(await checkoutA).toMatchObject({ code: "sign-in-superseded" });
    await expect(checkoutB).resolves.toBe("opened");

    const sent = create.mock.calls.map((call) => call[0] as { offerId: string; idempotencyKey: string });
    expect(sent.map((call) => call.offerId)).toEqual(["offer-a", "offer-b"]);
    expect(sent[1]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
    // A's answer settled the mutation but was never opened — B's own, fresh answer was.
    expect(fixture.opened).toEqual(["https://checkout.example/offer-b"]);
  });

  test("A pending → newer B signs in on the SAME installation → A's late REFUSAL settles first → B still opens", async () => {
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const create = fixture.transport.createCheckout as ReturnType<typeof vi.fn>;
    const gateA = heldAnswer<unknown>();
    create.mockImplementationOnce(() => gateA.promise);
    create.mockResolvedValueOnce({
      status: "ready",
      checkoutUrl: "https://checkout.example/offer-b",
      intentId: "int-b",
    });
    await signIn(fixture.manager, "reauth");
    const checkoutA = fixture.manager.openCheckout("offer-a").catch((error: unknown) => error);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    fixture.manager.cancelEmailSignIn();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ownerSession({ uid: "owner-b", email: "b@example.test" }),
    );
    await presentLink(fixture, "reauth", 1, { email: "b@example.test" });
    await fixture.manager.confirmEmailSignIn();

    const checkoutB = fixture.manager.openCheckout("offer-b");
    await Promise.resolve();
    expect(create).toHaveBeenCalledTimes(1);

    gateA.reject(new AccountCallableError("billing-not-configured", 400));
    // A's own refusal is A's own — the owner switch does not hand it to B.
    await checkoutA;
    await expect(checkoutB).resolves.toBe("opened");

    const keys = create.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  test("two callers of the SAME pending record share one send, one key and one answer", async () => {
    // A double-click, or a resumed flow beside the original: one request goes out, and whatever it
    // answers — success here — is what both callers receive.
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const create = fixture.transport.createCheckout as ReturnType<typeof vi.fn>;
    const gate = heldAnswer<unknown>();
    create.mockImplementationOnce(async () => gate.promise);
    await signIn(fixture.manager, "reauth");
    const first = fixture.manager.openCheckout("offer-a");
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const second = fixture.manager.openCheckout("offer-a");
    await Promise.resolve();
    expect(create).toHaveBeenCalledTimes(1);

    gate.resolve({ status: "ready", checkoutUrl: "https://checkout.example/offer-a", intentId: "int-a" });
    await expect(first).resolves.toBe("opened");
    await expect(second).resolves.toBe("opened");
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0]![0] as { idempotencyKey: string }).idempotencyKey).toBe("idem-1");
  });

  test("two callers of the same record whose shared send is LOST both learn that, and the retry is one request under the same key", async () => {
    // The "different order of answers" case has one answer by construction: the send is shared. What
    // must hold is that the record survives the shared failure once, and the retry re-sends it once.
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const create = fixture.transport.createCheckout as ReturnType<typeof vi.fn>;
    const gate = heldAnswer<unknown>();
    create.mockImplementationOnce(async () => gate.promise);
    await signIn(fixture.manager, "reauth");
    const first = fixture.manager.openCheckout("offer-a").catch((error: unknown) => error);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const second = fixture.manager.openCheckout("offer-a").catch((error: unknown) => error);

    gate.reject(new AccountCallableError("network", 0));
    expect(await first).toMatchObject({ code: "network" });
    expect(await second).toMatchObject({ code: "network" });

    await expect(fixture.manager.openCheckout("offer-a")).resolves.toBe("opened");
    const keys = create.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual(["idem-1", "idem-1"]);
  });
});

describe("the login email remembered on this computer", () => {
  const stored = (email: string, uid = "owner-uid") => JSON.stringify({ v: 1, email, uid, savedAt: NOW - 1000 });

  function loggedText(): string {
    return JSON.stringify([logSpy.warn.mock.calls, logSpy.error.mock.calls, logSpy.info.mock.calls]);
  }

  test("a verified sign-in is remembered, and shown once the owner session is gone", async () => {
    const remembered = { value: "", writes: [] as (string | null)[] };
    const { manager } = fakes({ remembered });
    await signIn(manager);
    manager.releaseOwnerSession();
    await manager.flushRememberedOwnerEmail();

    const state = manager.state();
    expect(state.ownerEmail).toBeUndefined();
    expect(state.rememberedOwnerEmail).toBe("owner@example.test");
    expect(state.ownerEmailNotice).toBeUndefined();
    expect(JSON.parse(remembered.value)).toMatchObject({ v: 1, email: "owner@example.test", uid: "owner-uid" });
  });

  test("after a restart the remembered address is shown when the server's mask agrees", async () => {
    const { manager } = fakes({
      remembered: { value: stored("owner@example.test") },
      binding: { value: "bound" },
      overview: overview({ accountDisplay: "o••••@example.test" }),
    });
    await manager.restoreFromInstallation();

    const state = manager.state();
    expect(state.phase).toBe("ready");
    expect(state.rememberedOwnerEmail).toBe("owner@example.test");
    expect(state.ownerEmailNotice).toBeUndefined();
  });

  test("a remembered address the server's mask contradicts is forgotten, told and logged without the address", async () => {
    logSpy.warn.mockClear();
    const remembered = { value: stored("someone@other.test"), writes: [] as (string | null)[] };
    const { manager } = fakes({
      remembered,
      binding: { value: "bound" },
      overview: overview({ accountDisplay: "o••••@example.test" }),
    });
    await manager.restoreFromInstallation();
    await manager.flushRememberedOwnerEmail();

    const state = manager.state();
    expect(state.rememberedOwnerEmail).toBeUndefined();
    expect(state.ownerEmailNotice).toMatchObject({
      kind: "mismatch",
      remembered: "someone@other.test",
      accountDisplay: "o••••@example.test",
    });
    expect(remembered.writes).toEqual([null]);
    expect(logSpy.warn).toHaveBeenCalledWith(expect.stringContaining("does not match"));
    expect(loggedText()).not.toContain("someone@other.test");
    expect(manager.exportDiagnostics().content).toContain("account.remembered-email");

    manager.dismissOwnerEmailNotice();
    expect(manager.state().ownerEmailNotice).toBeUndefined();
  });

  test("a sign-in with a different address than the remembered one tells the owner", async () => {
    const { manager } = fakes({ remembered: { value: stored("previous@example.test") } });
    await signIn(manager);

    expect(manager.state().ownerEmailNotice).toMatchObject({
      kind: "changed",
      previous: "previous@example.test",
      current: "owner@example.test",
      sameAccount: true,
    });
    expect(loggedText()).not.toContain("previous@example.test");
  });

  test("a sign-in as a different account says so", async () => {
    const { manager } = fakes({ remembered: { value: stored("owner@example.test", "another-uid") } });
    await signIn(manager);

    expect(manager.state().ownerEmailNotice).toMatchObject({ kind: "changed", sameAccount: false });
  });

  test("the same address signing in again changes nothing and tells nobody", async () => {
    const remembered = { value: stored("OWNER@example.test"), writes: [] as (string | null)[] };
    const { manager } = fakes({ remembered });
    await signIn(manager);
    await manager.flushRememberedOwnerEmail();

    expect(manager.state().ownerEmailNotice).toBeUndefined();
    expect(remembered.writes).toEqual([]);
  });

  test("a store that cannot be read is told and logged, and the page falls back to the mask", async () => {
    logSpy.error.mockClear();
    const { manager } = fakes({
      remembered: { value: "", failRead: true },
      binding: { value: "bound" },
      overview: overview({ accountDisplay: "o••••@example.test" }),
    });
    await manager.restoreFromInstallation();

    expect(manager.state().rememberedOwnerEmail).toBeUndefined();
    expect(manager.state().ownerEmailNotice).toMatchObject({ kind: "storage-failed", operation: "read" });
    expect(logSpy.error).toHaveBeenCalledWith(expect.stringContaining("could not be read"), expect.anything());
  });

  test("an unreadable record is told, logged and removed", async () => {
    const remembered = { value: "{not json", writes: [] as (string | null)[] };
    const { manager } = fakes({ remembered, binding: { value: "bound" } });
    await manager.restoreFromInstallation();
    await manager.flushRememberedOwnerEmail();

    expect(manager.state().ownerEmailNotice).toMatchObject({ kind: "storage-failed", operation: "read" });
    expect(remembered.writes).toEqual([null]);
  });

  test("a save that fails is told and logged", async () => {
    logSpy.error.mockClear();
    const { manager } = fakes({ remembered: { value: "", failWrites: true } });
    await signIn(manager);
    await manager.flushRememberedOwnerEmail();

    expect(manager.state().ownerEmailNotice).toMatchObject({ kind: "storage-failed", operation: "write" });
    expect(logSpy.error).toHaveBeenCalledWith(expect.stringContaining("could not be saved"), expect.anything());
  });

  test("signing this computer out forgets it, without a notice", async () => {
    const remembered = { value: "", writes: [] as (string | null)[] };
    const { manager } = fakes({ remembered, binding: { value: "absent" } });
    await signIn(manager);
    await manager.signOutInstallation({ disconnect: true });
    await manager.flushRememberedOwnerEmail();

    expect(remembered.writes.at(-1)).toBeNull();
    expect(remembered.value).toBe("");
    expect(manager.state().rememberedOwnerEmail).toBeUndefined();
    expect(manager.state().ownerEmailNotice).toBeUndefined();
  });
});

describe("a refused restore asks before anything else happens", () => {
  const refuse = (transport: AccountTransport): void => {
    (transport.completeInstallationRegistration as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "refused" as const,
      claimsChanged: false,
      errorReason: { reason: "account-mismatch" },
    });
  };

  test("the code says there is nothing to restore, the prompt is held, and no registration follows", async () => {
    logSpy.warn.mockClear();
    const { manager, transport } = fakes({ enrolled: false });
    refuse(transport);

    await expect(signIn(manager, "recover-uid")).rejects.toMatchObject({ code: "nothing-to-recover" });

    expect(manager.state().lastError).toBe("nothing-to-recover");
    expect(manager.state().recoveryRefused?.email).toBe("owner@example.test");
    expect(transport.completeInstallationRegistration).toHaveBeenCalledOnce();
    expect(transport.startTrial).not.toHaveBeenCalled();
    expect(JSON.stringify(logSpy.warn.mock.calls)).not.toContain("owner@example.test");

    manager.dismissRecoveryRefused("back");
    expect(manager.state().recoveryRefused).toBeUndefined();
    expect(manager.state().lastError).toBeUndefined();
    expect(transport.completeInstallationRegistration).toHaveBeenCalledOnce();
  });

  test("a refused registration keeps `account-mismatch` and asks nothing", async () => {
    const { manager, transport } = fakes({ enrolled: false });
    refuse(transport);

    await expect(signIn(manager, "enrol")).rejects.toMatchObject({ code: "account-mismatch" });

    expect(manager.state().recoveryRefused).toBeUndefined();
  });

  test("a new sign-in clears a prompt nobody answered", async () => {
    const { manager, transport } = fakes({ enrolled: false });
    refuse(transport);
    await expect(signIn(manager, "recover-uid")).rejects.toMatchObject({ code: "nothing-to-recover" });
    expect(manager.state().recoveryRefused).toBeDefined();

    await manager.beginEmailSignIn("owner@example.test", "enrol");

    expect(manager.state().recoveryRefused).toBeUndefined();
  });
});
