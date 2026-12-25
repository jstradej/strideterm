// The Account page, state by state.
//
// The assertions that matter are the ones about what is NOT on screen: no price this client
// assembled, no invoice, no checkout URL, and — in every lapsed state — the sentence that says the
// local app is free. The rest of the page is a rendering of what the server sent, and a test that
// re-derived the same value from the same input would only be checking that Vue works.
import { flushPromises } from "@vue/test-utils";
import { describe, expect, test } from "vitest";
import { ACCOUNT_ERROR_CODES } from "../../../../electron/backend/account/account-state.js";
import {
  registerSettingsAccountTabHooks,
  render,
  stateFor,
  authState,
  overview,
  NOW,
} from "../../../../test/helpers/SettingsAccountTab-harness.js";

registerSettingsAccountTabHooks();

describe("opt-in diagnostics", () => {
  /** Opens the section, which is collapsed until somebody asks for it. */
  async function openDiagnostics(wrapper: Awaited<ReturnType<typeof render>>["wrapper"]) {
    const toggle = wrapper.findAll("button").find((button) => button.text().includes("Send diagnostics to support"));
    expect(toggle).toBeTruthy();
    await toggle!.trigger("click");
    await flushPromises();
  }

  test("says what is in the report before anything is sent", async () => {
    const { wrapper } = await render(stateFor());
    await openDiagnostics(wrapper);
    const text = wrapper.text();
    // The consent has to describe the thing being consented to.
    expect(text).toContain("No terminal output");
    expect(text.toLowerCase()).toContain("no passwords");
    expect(text).toContain("Save it first if you would like to read it");
  });

  test("sending answers with a reference to quote, and never with the report", async () => {
    const state = stateFor();
    const { wrapper, calls, store } = await render(state);
    await openDiagnostics(wrapper);
    // The broadcast state is what carries the reference back, so every window shows the same one.
    state.lastDiagnosticsReportId = "rep-0123456789abcdef";
    const send = wrapper.findAll("button").find((button) => button.text() === "Send");
    await send!.trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountSubmitDiagnostics")).toBe(true);
    expect(store.state.lastDiagnosticsReportId).toBe("rep-0123456789abcdef");
    expect(wrapper.text()).toContain("rep-0123456789abcdef");
  });

  test("the note the user typed is the only thing the renderer contributes", async () => {
    const { wrapper, calls } = await render(stateFor());
    await openDiagnostics(wrapper);
    await wrapper.find(".account-confirm input[type='text']").setValue("it says lapsed and I paid");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Send")!
      .trigger("click");
    await flushPromises();
    const call = calls.find((entry) => entry.method === "accountSubmitDiagnostics");
    expect(call?.payload).toEqual({ note: "it says lapsed and I paid" });
  });

  test("saving locally goes through the vetted save dialog and reports where it landed", async () => {
    const { wrapper, calls } = await render(stateFor());
    await openDiagnostics(wrapper);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Save to a file")!
      .trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountExportDiagnostics")).toBe(true);
    const save = calls.find((call) => call.method === "saveFile");
    expect(save?.payload).toMatchObject({ defaultPath: "strideterm-diagnostics-2026-03-10T00-00-00.json" });
    expect(wrapper.text()).toContain("Downloads/strideterm-diagnostics-2026-03-10T00-00-00.json");
  });

  test("a desktop that is not enrolled can still save, and is told why it cannot send", async () => {
    // The state the page is in is usually part of what is broken; a report you can only produce once
    // everything works is a report nobody needs.
    const { wrapper } = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
    });
    await openDiagnostics(wrapper);
    expect(wrapper.findAll("button").some((button) => button.text() === "Send")).toBe(false);
    expect(wrapper.findAll("button").some((button) => button.text() === "Save to a file")).toBe(true);
    expect(wrapper.text()).toContain("save the file and attach it to an email");
  });

  test("a refusal is explained in our own words and points at the fallback", async () => {
    const { wrapper, store } = await render(stateFor());
    await openDiagnostics(wrapper);
    store.actionError = "daily-limit";
    await flushPromises();
    expect(wrapper.text()).toContain("Save the file instead");
  });
});

// ---------------------------------------------------------------------------
// The follow-up's UI half: F03, F06, F09 and F11
// ---------------------------------------------------------------------------
describe("what the page is allowed to claim about a send (F03)", () => {
  test("an UNKNOWN send result is neither a success nor a failure on screen", async () => {
    // The three sentences a person needs, and the page had none of them: the result is unknown, the
    // message may have arrived anyway, and asking for another link stops the older one working
    // (phase-0 row 26). Claiming "sent" would be a claim this desktop cannot make.
    const { wrapper } = await render(
      stateFor({ phase: "ready", auth: authState({ sendOutcome: "unknown", manualOnly: true }) }),
    );
    const text = wrapper.text();
    expect(text).toContain("did not confirm whether the link");
    expect(text).toContain("check that mailbox");
    expect(text).toContain("a new one stops the older link working");
    // And it does NOT say the link was sent.
    expect(text).not.toContain("A sign-in link was sent to");
  });

  test("an ANSWERED send still says it was sent", async () => {
    const { wrapper } = await render(stateFor({ phase: "ready", auth: authState() }));
    expect(wrapper.text()).toContain("A sign-in link was sent to");
    expect(wrapper.text()).not.toContain("did not confirm whether the link");
  });

  test.each([
    ["recover-uid", "nothing is registered automatically"],
    ["enrol", "No trial is started"],
    ["enrol-with-trial", "14-day free trial starts"],
  ])("a `%s` attempt says what opening the link will do", async (purpose, sentence) => {
    const { wrapper } = await render(
      stateFor({ phase: "ready", auth: authState({ phase: "awaiting-link", purpose }) }),
    );
    expect(wrapper.text()).toContain(sentence);
  });

  test.each([
    ["recover-uid", "restores it"],
    ["enrol", "No trial is started"],
    ["enrol-with-trial", "starts the 14-day free trial"],
    ["reauth", "signs this computer in as owner@example.test"],
  ])("a confirmed `%s` link names what the button will do", async (purpose, sentence) => {
    const { wrapper } = await render(
      stateFor({ phase: "ready", auth: authState({ phase: "awaiting-confirmation", purpose }) }),
    );
    const text = wrapper.text();
    expect(text).toContain("Email confirmed — finish on this computer");
    expect(text).toContain(sentence);
    expect(text).toContain("Not your address");
  });

  test("a `reauth` attempt has no next-step sentence", async () => {
    const { wrapper } = await render(
      stateFor({ phase: "ready", auth: authState({ phase: "awaiting-link", purpose: "reauth" }) }),
    );
    const text = wrapper.text();
    expect(text).toContain("A sign-in link was sent to");
    expect(text).not.toContain("nothing is registered automatically");
    expect(text).not.toContain("No trial is started");
    expect(text).not.toContain("14-day free trial starts");
  });
});

describe("the trial button asks for the authentication it needs (F06)", () => {
  test("a used installation key is not offered another account trial", async () => {
    const { wrapper } = await render(
      stateFor({
        trialIneligibility: "trial-already-used",
        lastError: "trial-already-used",
        overview: overview({ entitlement: { state: "unbound", source: "trial" } }),
        entitlement: { state: "unbound", source: "trial" },
      }),
    );
    expect(wrapper.text()).toContain("Using another account or email will not make it eligible again.");
    expect(wrapper.text()).not.toContain("Start 14-day trial");
  });

  test("a definite trial refusal is explained and does not offer the same trial again", async () => {
    const refusal = stateFor({
      trialIneligibility: "trial-account-has-billing-history",
      lastError: "trial-account-has-billing-history",
      overview: overview({ entitlement: { state: "unbound", source: "trial" } }),
      entitlement: { state: "unbound", source: "trial" },
    });
    const { wrapper, store } = await render(refusal);
    expect(wrapper.text()).toContain("This account has billing history, so it is not eligible for a free trial.");
    expect(wrapper.text()).not.toContain("Start 14-day trial");
    store.state = { ...refusal, lastError: undefined };
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("This account has billing history, so it is not eligible for a free trial.");
    expect(wrapper.text()).not.toContain("Start 14-day trial");
  });

  test("with no recent authentication it starts a `trial` sign-in rather than calling the endpoint", async () => {
    // The finding, exactly: "Tlačítko trialu poté přímo volá owner endpoint bez zahájení potřebné
    // autentizace." The owner credential is transient, so after a restart there is none and the call
    // could only fail.
    const { wrapper, calls } = await render(
      stateFor({
        needsRecentAuth: true,
        overview: overview({ entitlement: { state: "unbound", source: "trial" } }),
        entitlement: { state: "unbound", source: "trial" },
      }),
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Start 14-day trial")!
      .trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountStartTrial")).toBe(false);
    expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
      email: "owner@example.test",
      purpose: "trial",
    });
  });

  test("with a live owner session it performs the trial directly", async () => {
    const { wrapper, calls } = await render(
      stateFor({
        needsRecentAuth: false,
        overview: overview({ entitlement: { state: "unbound", source: "trial" } }),
        entitlement: { state: "unbound", source: "trial" },
      }),
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Start 14-day trial")!
      .trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountStartTrial")).toBe(true);
    expect(calls.some((call) => call.method === "accountBeginSignIn")).toBe(false);
  });
});

describe("who owns the flow, and which errors are visible (F09)", () => {
  test("visibility hands sign-in notices back without releasing or unmounting the auth flow", async () => {
    const { wrapper, calls, store } = await render(
      stateFor({ auth: authState({ phase: "awaiting-confirmation" }) }),
      {},
      { visible: true },
    );
    expect(store.signInPanelMounted).toBe(true);

    await wrapper.setProps({ visible: false });
    expect(store.signInPanelMounted).toBe(false);
    expect(calls.some((call) => call.method === "accountReleaseSignInFlow")).toBe(false);
    expect(wrapper.text()).toContain("Email confirmed — finish on this computer");

    await wrapper.setProps({ visible: true });
    expect(store.signInPanelMounted).toBe(true);
    expect(calls.some((call) => call.method === "accountReleaseSignInFlow")).toBe(false);
  });

  test("closing the panel releases the flow it owns", async () => {
    // Unmounting used to clear a UI interval and nothing else, so closing the dialog left an attempt
    // waiting and — for a change of address or a deletion — a live credential held for a form that
    // had just gone away. The BACKEND decides whether this panel is the owner, which is why the call
    // is unconditional here.
    const { wrapper, calls } = await render(stateFor({ auth: authState({ purpose: "change-email" }) }));
    wrapper.unmount();
    await flushPromises();
    expect(calls.some((call) => call.method === "accountReleaseSignInFlow")).toBe(true);
    // And it is NOT a cancel: a cancel is a person pressing a button, and it would end the attempt
    // whichever window was showing it.
    expect(calls.some((call) => call.method === "accountCancelSignIn")).toBe(false);
  });

  test("an error the BACKEND reported is shown without any rejected call", async () => {
    // The broker writes `state.lastError` for the things nobody asked for — the attempt expiring, the
    // polling loop meeting an address mismatch — and `errorMessage` read only the store's own
    // `actionError`. So the page went on saying "check your email" for an attempt that had failed.
    const { wrapper } = await render(stateFor({ auth: authState(), lastError: "address-mismatch" }));
    expect(wrapper.find(".account-error").text()).toContain("not the one this link was sent to");
  });

  test("an action's own refusal wins over an older backend one", async () => {
    const { wrapper, store } = await render(stateFor({ lastError: "address-mismatch" }));
    store.actionError = "too-many-attempts";
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".account-error").text()).toContain("Too many attempts");
  });
});

describe("which backend, and why there is none (F11)", () => {
  test("a qa build says so, and a prod one does not shout about it", async () => {
    const qa = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
      authEnvironment: "qa",
    });
    expect(qa.wrapper.text()).toContain("qa");
    const prod = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
      authEnvironment: "prod",
    });
    expect(prod.wrapper.text()).not.toContain("account service");
  });

  test("each reason a sign-in is unavailable has a sentence of its own", async () => {
    // Operator problems, one sentence each. The page used to have one sentence between them, so "no
    // broker named for this local build" and "this build has no control plane" read identically.
    const seen = new Set<string>();
    for (const reason of [
      "not-configured",
      "local-origin-missing",
      "local-origin-invalid",
      "environment-unsupported",
      "environment-unresolved",
      "environment-contradiction",
      "environment-mismatch",
      "local-endpoint-invalid",
    ]) {
      const { wrapper } = await render({
        phase: "signed-out",
        busy: false,
        needsRecentAuth: true,
        signInAvailable: false,
        signInUnavailableReason: reason,
      });
      const shown = wrapper.find(".account-note--warn").text();
      expect(shown, reason).toContain("Signing in is not available");
      seen.add(shown);
    }
    expect(seen.size).toBe(8);
  });
});

// The feedback the page owes somebody who just pressed a button (2026-09-13).
describe("progress and refusals are where the person is looking", () => {
  test("a busy operation says what it is doing, instead of only greying buttons out", async () => {
    // Redeeming the link and registering the machine is three server round trips. With only
    // `:disabled` to show for it the page looked frozen for five seconds, and the reasonable
    // response to a frozen page is to press again.
    const { wrapper } = await render({
      phase: "signing-in",
      busy: true,
      needsRecentAuth: true,
      installationRegistered: false,
      signInAvailable: true,
      auth: {
        phase: "verifying",
        email: "owner@example.test",
        purpose: "enrol-with-trial",
        expiresAt: NOW + 600_000,
        canResendAt: NOW,
        manualOnly: false,
        sendsUsed: 1,
        sendOutcome: "sent",
      },
    });

    const busy = wrapper.find(".account-completing");
    expect(busy.exists()).toBe(true);
    expect(busy.text()).toContain("registering this computer and activating your free trial");
    // Announced, not merely drawn: the spinner itself is decorative.
    expect(busy.attributes("role")).toBe("status");
    expect(wrapper.find(".account-spinner").attributes("aria-hidden")).toBe("true");
  });

  test("the spinner is IN the button that was pressed, not only at the top of the panel", async () => {
    // Feedback belongs at the point of interaction. A muted progress line above a card the person has
    // scrolled past is not an answer to their click — which is how a five-second registration read as
    // a page that had ignored the press.
    let release: (() => void) | undefined;
    const { wrapper } = await render(
      {
        phase: "signing-in",
        busy: false,
        needsRecentAuth: true,
        installationRegistered: false,
        signInAvailable: true,
        auth: {
          phase: "awaiting-confirmation",
          email: "owner@example.test",
          purpose: "enrol-with-trial",
          expiresAt: NOW + 600_000,
          canResendAt: NOW,
          manualOnly: false,
          sendsUsed: 1,
          sendOutcome: "sent",
        },
      },
      { accountConfirmSignIn: () => new Promise<void>((resolve) => (release = resolve)) },
    );

    const confirm = wrapper.findAll("button").find((b) => b.text().includes("Sign in and start 14-day free trial"))!;
    expect(confirm.find(".button-spinner").exists()).toBe(false);

    await confirm.trigger("click");
    await wrapper.vm.$nextTick();
    expect(confirm.find(".button-spinner").exists()).toBe(true);
    // Exactly one button spins: `busy` is true for all of them, and a spinner in each would say
    // nothing about the one that was pressed.
    expect(wrapper.findAll(".button-spinner")).toHaveLength(1);

    release!();
    await flushPromises();
    expect(wrapper.find(".button-spinner").exists()).toBe(false);
  });

  test("a refused action stops its spinner too", async () => {
    // A button that spins for ever after a failure also hides the error the page has just rendered.
    const { wrapper } = await render(
      {
        phase: "signed-out",
        busy: false,
        needsRecentAuth: true,
        installationRegistered: false,
        signInAvailable: true,
      },
      { accountBeginSignIn: () => Promise.reject(new Error("account callable rejected: network")) },
    );

    const emailField = wrapper.find('input[type="email"]');
    await emailField.setValue("owner@example.test");
    const cont = wrapper.findAll("button").find((b) => b.text().trim() === "Continue")!;
    await cont.trigger("click");
    await flushPromises();

    expect(wrapper.find(".button-spinner").exists()).toBe(false);
  });

  test("nothing spins when nothing is happening", async () => {
    const { wrapper } = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      installationRegistered: false,
      signInAvailable: true,
    });
    expect(wrapper.find(".account-busy").exists()).toBe(false);
  });

  test("a refusal renders ABOVE the page, not at the bottom of it", async () => {
    // It used to be the last element of a long scrolling panel. A failure resets the view to the
    // top, so the alert sat off-screen and the app read as having said nothing at all — which is
    // exactly how a registration that died on a missing installation session was reported.
    const { wrapper } = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      installationRegistered: false,
      signInAvailable: true,
      lastError: "not-configured",
    });

    const error = wrapper.find(".account-error");
    expect(error.exists()).toBe(true);
    expect(error.attributes("role")).toBe("alert");
    expect(error.text()).toContain("hosted control plane");
    // First, before the body of the panel.
    const html = wrapper.html();
    expect(html.indexOf("account-error")).toBeLessThan(html.indexOf("Sign in"));
  });

  test("a missing installation session is named, not reported as unknown", async () => {
    // The backend now refuses with `not-configured` instead of a bare Error, so this is the code
    // that reaches the page. `unknown` has no sentence anybody can act on.
    expect(ACCOUNT_ERROR_CODES).toContain("not-configured");
  });
});
