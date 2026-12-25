// The Account page, state by state.
//
// The assertions that matter are the ones about what is NOT on screen: no price this client
// assembled, no invoice, no checkout URL, and — in every lapsed state — the sentence that says the
// local app is free. The rest of the page is a rendering of what the server sent, and a test that
// re-derived the same value from the same input would only be checking that Vue works.
import { flushPromises } from "@vue/test-utils";
import { describe, expect, test, vi } from "vitest";
import { ACCOUNT_ERROR_CODES } from "../../../../electron/backend/account/account-state.js";
import {
  registerSettingsAccountTabHooks,
  render,
  stateFor,
  authState,
  NOW,
  overview,
  type AnyState,
} from "../../../../test/helpers/SettingsAccountTab-harness.js";

registerSettingsAccountTabHooks();

describe("the account page", () => {
  test.each(["overview", "account"] as const)(
    "%s keeps progress visible after the email link is consumed",
    async (view) => {
      const { wrapper, store } = await render(
        stateFor({
          phase: "signing-in",
          busy: true,
          auth: authState({ phase: "verifying", purpose: "enrol-with-trial" }),
        }),
        {},
        { view },
      );
      expect(wrapper.text()).toContain("Finishing sign-in…");
      expect(wrapper.text()).toContain("activating your free trial");
      expect(wrapper.find('[role="status"] .account-spinner').exists()).toBe(true);

      store.state = {
        phase: "signed-out",
        busy: true,
        needsRecentAuth: true,
        installationRegistered: false,
        signInAvailable: true,
      };
      await flushPromises();
      expect(wrapper.text()).toContain("Finishing sign-in…");
      expect(wrapper.find('input[type="email"]').exists()).toBe(false);

      store.state = stateFor({ busy: false, auth: undefined });
      await flushPromises();
      expect(wrapper.text()).not.toContain("Finishing sign-in…");
      wrapper.unmount();
    },
  );

  test("verifying a restore says restoring, not registering", async () => {
    const { wrapper } = await render(
      stateFor({
        phase: "signing-in",
        busy: true,
        auth: authState({ phase: "verifying", purpose: "recover-uid" }),
      }),
      {},
      { view: "overview" },
    );
    expect(wrapper.text()).toContain("restoring this computer's enrolment");
    expect(wrapper.text()).not.toContain("registering");
    wrapper.unmount();
  });

  describe("a refused restore", () => {
    const refused = () =>
      stateFor({
        phase: "signed-out",
        ownerEmail: undefined,
        installationRegistered: false,
        needsRecentAuth: true,
        overview: null,
        entitlement: undefined,
        recoveryRefused: { email: "t-test@example.test", at: NOW },
        lastError: "nothing-to-recover",
      });

    test("asks instead of showing the generic alert, and Yes sends an enrol link", async () => {
      const { wrapper, calls } = await render(refused(), {}, { view: "overview" });
      const prompt = wrapper.find(".account-recovery-refused");
      expect(prompt.text()).toContain("Nothing to restore for t-test@example.test");
      expect(prompt.text()).toContain("No trial is started.");
      expect(wrapper.text()).not.toContain("so there is nothing to restore");
      expect(wrapper.findAll('[role="alert"]')).toHaveLength(1);

      await prompt
        .findAll("button")
        .find((button) => button.text() === "Yes, send a link")!
        .trigger("click");
      await flushPromises();
      const methods = calls.map((call) => call.method);
      expect(methods.indexOf("accountDismissRecoveryRefused")).toBeGreaterThanOrEqual(0);
      expect(methods.indexOf("accountDismissRecoveryRefused")).toBeLessThan(methods.indexOf("accountBeginSignIn"));
      expect(calls.find((call) => call.method === "accountDismissRecoveryRefused")?.payload).toEqual({
        answer: "register",
      });
      expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
        email: "t-test@example.test",
        purpose: "enrol",
      });
      wrapper.unmount();
    });

    test("No goes back to the form with the address kept and sends nothing", async () => {
      const { wrapper, calls } = await render(refused(), {}, { view: "overview" });
      await wrapper
        .find(".account-recovery-refused")
        .findAll("button")
        .find((button) => button.text() === "No")!
        .trigger("click");
      await flushPromises();
      expect(calls.find((call) => call.method === "accountDismissRecoveryRefused")?.payload).toEqual({
        answer: "back",
      });
      expect(calls.some((call) => call.method === "accountBeginSignIn")).toBe(false);
      expect((wrapper.find('input[type="email"]').element as HTMLInputElement).value).toBe("t-test@example.test");
      wrapper.unmount();
    });
  });

  test("failed registration exits progress and shows the error", async () => {
    const { wrapper, store } = await render(
      stateFor({ phase: "signing-in", busy: true, auth: authState({ phase: "verifying", purpose: "enrol" }) }),
      {},
      { view: "overview" },
    );
    store.state = {
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      installationRegistered: false,
      signInAvailable: true,
      lastError: "network",
    };
    await flushPromises();
    expect(wrapper.text()).not.toContain("Finishing sign-in…");
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.find('input[type="email"]').exists()).toBe(true);
    wrapper.unmount();
  });

  test("signed out, it is ONE address field and a Continue button, with no password anywhere", async () => {
    const { wrapper } = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
    });
    expect(wrapper.text()).toContain("Sign in");
    expect(wrapper.text()).toContain("There is no password");
    expect(wrapper.text()).toContain("The desktop app itself is free");
    // The whole password vocabulary is gone from the page, not merely from the flow.
    expect(wrapper.findAll("input[type='password']")).toHaveLength(0);
    expect(wrapper.text()).not.toContain("Forgot password");
    expect(wrapper.text()).not.toContain("Create account");
  });

  test("the onboarding is EXPLICITLY chosen before a link is sent", async () => {
    // Plan section 9: a new user completes an onboarding they explicitly chose. A single Continue
    // that silently started a trial would not be a choice.
    const { wrapper, calls } = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
    });
    await wrapper.find(".custom-select__button").trigger("click");
    expect(document.body.querySelectorAll(".custom-select__option")).toHaveLength(3);
    await wrapper.find(".custom-select__button").trigger("click");
    await wrapper.find("input[type='email']").setValue("owner@example.test");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Continue")!
      .trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
      email: "owner@example.test",
      purpose: "enrol-with-trial",
    });
  });

  test("bootstrap failure stays in the sign-in form, preserves the email, and retries the frozen request", async () => {
    const retry = vi.fn(async () => undefined);
    const { wrapper, calls } = await render(
      stateFor({
        phase: "signed-out",
        onlineBootstrap: {
          phase: "failed",
          purpose: "sign-in",
          url: "https://bootstrap.example.test/prod.json",
          error: {
            stage: "fetch",
            category: "dns",
            code: "ENOTFOUND",
            message: "The server address could not be resolved.",
          },
        },
      }),
      { accountRetryOnlineBootstrap: retry },
    );

    const email = wrapper.find('input[type="email"]');
    await email.setValue("owner@example.test");
    expect(wrapper.text()).toContain("Online services configuration could not be downloaded");
    expect(wrapper.text()).toContain("Firebase and our relay servers");
    expect(wrapper.text()).toContain("email was not sent");
    expect(wrapper.text()).toContain("ENOTFOUND");
    expect(wrapper.text()).toContain("https://bootstrap.example.test/prod.json");
    expect(calls.some((call) => call.method === "accountBeginSignIn")).toBe(false);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Try again")!
      .trigger("click");
    await flushPromises();
    expect(retry).toHaveBeenCalledOnce();
    expect((wrapper.find('input[type="email"]').element as HTMLInputElement).value).toBe("owner@example.test");
    expect(calls.some((call) => call.method === "accountBeginSignIn")).toBe(false);
    wrapper.unmount();
  });

  test("a cached configuration warning stays non-blocking and cannot retry a sign-in", async () => {
    const { wrapper } = await render(
      stateFor({
        phase: "signing-in",
        lastError: "network",
        onlineBootstrap: {
          phase: "cache-warning",
          purpose: "sign-in",
          url: "https://bootstrap.example.test/prod.json",
          error: {
            stage: "verify",
            category: "verification",
            refusal: "unknown-key",
            message: "The configuration was signed by an untrusted key.",
          },
        },
        auth: authState(),
      }),
    );
    expect(wrapper.text()).toContain("A previously verified saved configuration remains available");
    expect(wrapper.text()).toContain("Could not reach the account service. Check your connection.");
    expect(wrapper.findAll("button").some((button) => button.text() === "Try update again")).toBe(false);
    expect(wrapper.text()).toContain("Check your email");
    wrapper.unmount();
  });

  test("a build with no sign-in configuration says so and disables Continue", async () => {
    const { wrapper } = await render({
      phase: "signed-out",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: false,
    });
    expect(wrapper.text()).toContain("Signing in is not available in this build");
    const continueButton = wrapper.findAll("button").find((button) => button.text() === "Continue")!;
    expect(continueButton.attributes("disabled")).toBeDefined();
  });

  test("waiting for the link says SENT, never delivered, and offers the honest next steps", async () => {
    const { wrapper } = await render({
      phase: "signing-in",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
      auth: authState(),
    });
    const text = wrapper.text();
    expect(text).toContain("A sign-in link was sent");
    expect(text).toContain("owner@example.test");
    expect(text).toContain("check the spam folder");
    expect(text).not.toContain("delivered");
    // Cancelling our own waiting is not a revocation of the link, and the page says so.
    expect(text).toContain("does not make the link itself stop working");
  });

  test("the resend button is a cooldown, and it counts down", async () => {
    const { wrapper } = await render({
      phase: "signing-in",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
      auth: authState({ canResendAt: Date.now() + 45_000 }),
    });
    const resend = wrapper.findAll("button").find((button) => button.text().startsWith("Send it again"))!;
    expect(resend.text()).toMatch(/Send it again in \d+s/);
    expect(resend.attributes("disabled")).toBeDefined();
  });

  test("the last step happens on THIS computer, and names the address", async () => {
    const { wrapper, calls } = await render({
      phase: "signing-in",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
      auth: authState({ phase: "awaiting-confirmation" }),
    });
    expect(wrapper.text()).toContain("Email confirmed — finish on this computer");
    expect(wrapper.text()).toContain("Nothing has happened on this computer yet");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Sign in on this computer")!
      .trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountConfirmSignIn")).toBe(true);
  });

  test("the pasted link is handed over once and the field is cleared", async () => {
    const { wrapper, calls } = await render({
      phase: "signing-in",
      busy: false,
      needsRecentAuth: true,
      signInAvailable: true,
      auth: authState({ manualOnly: true }),
    });
    expect(wrapper.text()).toContain("Paste the whole sign-in link");
    expect(wrapper.text()).toContain("never opens it");
    // AND WHERE TO GET IT. Phase 0's delivery step read a real message: the plain-text alternative
    // carries the anchor's WORDS and no URL, so somebody who copies what they can see pastes a
    // sentence and meets `invalid-code`. The instruction that avoids that is part of this panel.
    expect(wrapper.text()).toContain("copy the address");
    const field = wrapper.find(".account-paste input");
    await field.setValue("https://auth.strideterm.com/c?attempt=abc&oobCode=CODE");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Use this link")!
      .trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountSubmitSignInLink")?.payload).toEqual({
      link: "https://auth.strideterm.com/c?attempt=abc&oobCode=CODE",
    });
    // The field does not keep a live sign-in code after it has been used.
    expect((field.element as HTMLInputElement).value).toBe("");
  });

  test("an enrolled desktop keeps its devices and entitlement while it reauthenticates", async () => {
    // Hiding the device list behind a sign-in form is how somebody loses the page that would have
    // told them which machine to remove.
    const { wrapper } = await render(stateFor({ auth: authState(), needsRecentAuth: true }));
    expect(wrapper.text()).toContain("A sign-in link was sent");
    expect(wrapper.text()).toContain("Workstation");
    expect(wrapper.find(".account-usage").text()).toContain("2 / 5");
  });

  test("an enrolling machine is offered enrolment, not a subscription", async () => {
    const { wrapper } = await render({
      phase: "enrolling",
      ownerEmail: "a@b.test",
      busy: false,
      needsRecentAuth: false,
    });
    expect(wrapper.text()).toContain("Add this desktop");
    expect(wrapper.text()).not.toContain("Subscribe monthly");
  });

  test("a paid account is labelled subscribed and does not offer another subscription", async () => {
    const { wrapper } = await render(stateFor());
    expect(wrapper.text()).toContain("Subscribed");
    expect(wrapper.text()).toContain("Manage billing");
    expect(wrapper.text()).not.toContain("Subscribe monthly");
    expect(wrapper.text()).not.toContain("€6 / month");
  });

  test("a scheduled cancellation shows its exact local deadline and a countdown, not the grace expiry", async () => {
    const end = Date.now() + 12 * 86_400_000;
    const scheduled = overview({
      entitlement: {
        state: "active",
        source: "subscription",
        notAfter: end + 3 * 86_400_000,
        cancellationAt: end,
        planLabel: "strIDEterm",
      },
    });
    const localDeadline = new Date(end).toLocaleString(undefined, {
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
    for (const view of ["overview", "account"] as const) {
      const { wrapper } = await render(
        stateFor({ overview: scheduled, entitlement: scheduled.entitlement }),
        {},
        { view },
      );
      expect(wrapper.text()).toContain("Cancellation scheduled");
      expect(wrapper.text()).toMatch(/12\s*days left/);
      expect(wrapper.text()).toContain(localDeadline);
      expect(wrapper.text()).not.toContain(new Date(end + 3 * 86_400_000).toLocaleDateString());
      expect(wrapper.text()).not.toContain("Subscribe monthly");
      wrapper.unmount();
    }
  });

  test("after cancellation the desktop keeps its free features and offers a new subscription", async () => {
    const ended = overview({ entitlement: { state: "lapsed", source: "none" } });
    const { wrapper } = await render(stateFor({ overview: ended, entitlement: ended.entitlement }));
    expect(wrapper.text()).toContain("Subscription ended");
    expect(wrapper.text()).toContain("Subscribe monthly");
    expect(wrapper.text()).toContain("Your terminals, workspaces");
    expect(wrapper.text()).not.toContain("Cancellation scheduled");
  });

  test("dates are dates, and a renewal is labelled as one", async () => {
    const { wrapper } = await render(stateFor());
    expect(wrapper.text()).toContain("Renews");
    expect(wrapper.text()).not.toContain("in 27 days");
  });

  test("last seen is a day and never a time of day", async () => {
    // Plan §8.4: the server coarsens it to the UTC day before it leaves, and the page must not imply
    // a precision the number does not have — rendering it as a datetime prints a midnight that never
    // happened. It also says, in words, that nothing is decided by it.
    const { wrapper } = await render(stateFor());
    const text = wrapper.text();
    // No clock time anywhere on the page: the only timestamps here are days.
    expect(text).not.toMatch(/[0-9]{1,2}:[0-9]{2}/);
    expect(wrapper.find('[title="Last seen is approximate"]').exists()).toBe(true);
  });

  test("the canonical desktop name is the one the phone shows", async () => {
    // One machine, one name. The server prefers `publicMeta.desktopLabel`; the page renders whatever
    // it was given and invents no local alias of its own.
    const patched = overview({
      installations: [
        {
          installationId: "inst-1",
          label: "Alice's workstation",
          registeredAt: NOW,
          isThisInstallation: true,
          state: "active",
        },
      ],
    });
    const { wrapper } = await render(stateFor({ overview: patched }));
    expect(wrapper.text()).toContain("Alice's workstation");
    expect(wrapper.text()).not.toContain("DESKTOP-");
  });

  test("a trial shows when it ends, and no invoice is rendered anywhere", async () => {
    const trial = overview({ entitlement: { state: "trial", source: "trial", notAfter: NOW + 3 * 86_400_000 } });
    const { wrapper } = await render(stateFor({ overview: trial, entitlement: trial.entitlement }));
    expect(wrapper.text()).toContain("Trial ends");
    // Invoice DOCUMENTS, not the word: the page legitimately says where invoices live, and the
    // merchant's own documents (numbers, tax lines, receipts) must never be rendered by us.
    for (const forbidden of ["Invoice #", "invoice #", "VAT", "Receipt"]) {
      expect(wrapper.text()).not.toContain(forbidden);
    }
    expect(wrapper.text()).toContain("€6 / month");
    expect(wrapper.text()).toContain("€60 / year");
  });

  test("past_due and lapsed both say the local app keeps working", async () => {
    for (const state of ["past_due", "lapsed", "revoked"]) {
      const patched = overview({ entitlement: { state, source: "subscription" } });
      const { wrapper } = await render(stateFor({ overview: patched, entitlement: patched.entitlement }));
      expect(wrapper.text().toLowerCase()).toContain("local");
      expect(wrapper.text().toLowerCase()).toMatch(/free|unaffected|keep working/);
    }
  });

  test("usage is shown as used-over-limit for all three caps", async () => {
    const { wrapper } = await render(stateFor());
    const usage = wrapper.find(".account-usage").text();
    expect(usage).toContain("2 / 5Desktops");
    expect(usage).toContain("1 / 5Phones");
    expect(usage).toContain("0 / 8Open relay sessions");
  });

  test("the device lists carry the canonical label, the last seen and a revoke", async () => {
    const { wrapper, calls } = await render(stateFor());
    expect(wrapper.text()).toContain("Workstation");
    expect(wrapper.text()).toContain("this one");
    expect(wrapper.text()).toContain("Pixel");
    expect(wrapper.find('[title="Last seen is approximate"]').exists()).toBe(true);

    const removeButtons = wrapper.findAll("button").filter((button) => button.text() === "Remove from account");
    expect(removeButtons.length).toBe(3);
    await removeButtons[0]!.trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountRevoke")).toBe(true);
  });

  test('"Connect phone" leads into the SAME pairing flow the Phone pairing section renders, not a QR of its own (plan §6, Fáze B)', async () => {
    const { wrapper } = await render(stateFor());
    const connect = wrapper.findAll("button").find((button) => button.text() === "Connect phone");
    expect(connect).toBeTruthy();
    await connect!.trigger("click");
    expect(wrapper.emitted("navigate-phones")).toHaveLength(1);

    // No enrollment QR anywhere near it — that path was removed, not moved.
    expect(wrapper.text()).not.toContain("enrollment");
  });

  test("overview offers a distinct 14-day start and existing-account sign-in", async () => {
    const { wrapper } = await render(
      { phase: "signed-out", busy: false, needsRecentAuth: true, signInAvailable: true },
      {},
      { view: "overview" },
    );
    expect(wrapper.text()).toContain("Start with 14 days free");
    expect(wrapper.text()).toContain("Sign in to an existing account");
    expect(wrapper.text()).toContain("Open terminals, follow tasks, and receive notifications on your phone");
    expect(wrapper.findAll("input[type='password']")).toHaveLength(0);
  });

  test("trial overview shows exact days and routes first-phone and plan actions", async () => {
    const trial = overview({ entitlement: { state: "trial", source: "trial", notAfter: Date.now() + 3 * 86_400_000 } });
    const { wrapper } = await render(
      stateFor({ overview: trial, entitlement: trial.entitlement }),
      {},
      { view: "overview", phoneCount: 0 },
    );
    expect(wrapper.find(".trial-indicator").text()).toContain("3days left");
    expect(wrapper.find(".trial-indicator").text()).toContain("Ends");
    expect(wrapper.find(".trial-indicator__track").attributes("aria-label")).toContain("3 days left");
    expect(wrapper.findAll(".trial-indicator__segment--filled")).toHaveLength(3);
    expect(wrapper.find(".trial-indicator__track").classes()).toContain("trial-indicator__track--orange");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Connect first phone")!
      .trigger("click");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "View plans")!
      .trigger("click");
    expect(wrapper.emitted("connect-first-phone")).toHaveLength(1);
    expect(wrapper.emitted("navigate-account")).toHaveLength(1);
  });

  test("overview marks an elapsed trial as ended and never shows zero days left", async () => {
    const deadline = Date.now() - 1;
    const trial = overview({ entitlement: { state: "trial", source: "trial", notAfter: deadline } });
    const { wrapper } = await render(
      stateFor({ overview: trial, entitlement: trial.entitlement }),
      {},
      { view: "overview" },
    );

    expect(wrapper.find(".account-overview-card h3").text()).toBe("Free trial ended");
    expect(wrapper.find(".account-overview-card--trial-ended").exists()).toBe(true);
    expect(wrapper.find(".trial-indicator--expired").text()).toContain("Mobile access has ended");
    expect(wrapper.find(".trial-indicator--expired").text()).toContain("Ended");
    expect(wrapper.find(".trial-indicator").text()).not.toContain("0days left");
    expect(wrapper.find(".trial-indicator").text()).toContain("Review your account to restore mobile access.");
    expect(wrapper.find(".trial-indicator__track").attributes("aria-label")).toContain("0 of 14 days remain");
    expect(wrapper.findAll(".trial-indicator__segment")).toHaveLength(14);
    expect(wrapper.findAll(".trial-indicator__segment--filled")).toHaveLength(0);
    expect(wrapper.text()).not.toContain("Connect your phone to get started.");
    expect(wrapper.findAll(".account-overview-card button").map((button) => button.text())).toEqual(["Review account"]);
  });

  test("expired trial with existing phones still offers account review and no phone action", async () => {
    const trial = overview({
      entitlement: { state: "trial", source: "trial", notAfter: Date.now() - 1 },
    });
    const { wrapper } = await render(
      stateFor({ overview: trial, entitlement: trial.entitlement }),
      {},
      { view: "overview", phoneCount: 2 },
    );

    expect(wrapper.findAll(".account-overview-card button").map((button) => button.text())).toEqual(["Review account"]);
    expect(wrapper.find(".trial-indicator").text()).toContain("Review your account to restore mobile access.");
    expect(wrapper.find(".trial-indicator").text()).not.toContain("Manage your connected phones below.");
  });

  test("server-lapsed trial uses the red ended card even without a deadline", async () => {
    const trial = overview({ entitlement: { state: "lapsed", source: "trial" } });
    const { wrapper } = await render(
      stateFor({ overview: trial, entitlement: trial.entitlement }),
      {},
      { view: "overview" },
    );

    expect(wrapper.find(".account-overview-card h3").text()).toBe("Trial ended");
    expect(wrapper.find(".account-overview-card--trial-ended").exists()).toBe(true);
    expect(wrapper.find(".trial-indicator--expired").exists()).toBe(true);
  });

  test("server-lapsed trial retains its reported end date", async () => {
    const deadline = Date.now() - 86_400_000;
    const trial = overview({ entitlement: { state: "lapsed", source: "trial", notAfter: deadline } });
    const { wrapper } = await render(
      stateFor({ overview: trial, entitlement: trial.entitlement }),
      {},
      { view: "overview" },
    );

    expect(wrapper.find(".trial-indicator--expired").text()).toContain(
      `Ended ${new Date(deadline).toLocaleString(undefined, {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      })}`,
    );
  });

  test("overview warns for the last three days but leaves later trials neutral", async () => {
    const nearExpiry = overview({
      entitlement: { state: "trial", source: "trial", notAfter: Date.now() + 3 * 86_400_000 },
    });
    const near = await render(
      stateFor({ overview: nearExpiry, entitlement: nearExpiry.entitlement }),
      {},
      { view: "overview" },
    );
    expect(near.wrapper.find(".trial-indicator--ending").exists()).toBe(true);

    const later = overview({
      entitlement: { state: "trial", source: "trial", notAfter: Date.now() + 4 * 86_400_000 },
    });
    const normal = await render(
      stateFor({ overview: later, entitlement: later.entitlement }),
      {},
      { view: "overview" },
    );
    expect(normal.wrapper.find(".trial-indicator--ending").exists()).toBe(false);
    expect(normal.wrapper.find(".trial-indicator--expired").exists()).toBe(false);
  });

  test("an active subscription never gets the expired trial treatment", async () => {
    const paid = overview({
      entitlement: { state: "active", source: "subscription", notAfter: Date.now() - 1 },
    });
    const { wrapper } = await render(
      stateFor({ overview: paid, entitlement: paid.entitlement }),
      {},
      { view: "overview" },
    );
    expect(wrapper.find(".account-overview-card h3").text()).toBe("Subscribed");
    expect(wrapper.find(".trial-indicator").exists()).toBe(false);
  });

  test("finite operator access counts down from its current absolute end date", async () => {
    const access = overview({
      entitlement: { state: "active", source: "operator", notAfter: Date.now() + 3 * 86_400_000 },
    });
    const { wrapper, store } = await render(
      stateFor({ overview: access, entitlement: access.entitlement }),
      {},
      { view: "overview" },
    );

    expect(wrapper.find(".account-overview-card h3").text()).toBe("Active access");
    expect(wrapper.find(".trial-indicator").text()).toContain("3days left");
    expect(wrapper.find(".trial-indicator").text()).toContain("Access until");
    expect(wrapper.findAll(".trial-indicator__segment--filled")).toHaveLength(3);
    expect(wrapper.find(".trial-indicator__track").classes()).toContain("trial-indicator__track--orange");

    const extended = overview({
      entitlement: { state: "active", source: "operator", notAfter: Date.now() + 22 * 86_400_000 - 5_000 },
    });
    store.state = stateFor({ overview: extended, entitlement: extended.entitlement });
    await flushPromises();
    expect(wrapper.find(".trial-indicator").text()).toContain("22days left");
    expect(wrapper.findAll(".trial-indicator__segment")).toHaveLength(14);
    expect(wrapper.findAll(".trial-indicator__segment--filled")).toHaveLength(14);
    expect(wrapper.find(".trial-indicator__track").classes()).toContain("trial-indicator__track--green");

    const shortened = overview({
      entitlement: { state: "active", source: "operator", notAfter: Date.now() + 6 * 86_400_000 - 5_000 },
    });
    store.state = stateFor({ overview: shortened, entitlement: shortened.entitlement });
    await flushPromises();
    expect(wrapper.find(".trial-indicator").text()).toContain("6days left");
    expect(wrapper.findAll(".trial-indicator__segment--filled")).toHaveLength(6);
    expect(wrapper.find(".trial-indicator__track").classes()).toContain("trial-indicator__track--orange");
  });

  test("finite access uses a 24-hour chart and positive hour/minute countdown in its final day", async () => {
    const deadline = Date.now() + 59 * 60_000;
    const access = overview({
      entitlement: { state: "active", source: "incident", notAfter: deadline },
    });
    const { wrapper } = await render(
      stateFor({ overview: access, entitlement: access.entitlement }),
      {},
      { view: "overview" },
    );

    expect(wrapper.find(".trial-indicator").text()).toContain("59mleft");
    expect(wrapper.find(".trial-indicator").text()).not.toContain("0hours left");
    expect(wrapper.findAll(".trial-indicator__segment")).toHaveLength(24);
    expect(wrapper.findAll(".trial-indicator__segment--filled")).toHaveLength(1);
    expect(wrapper.find(".trial-indicator__track").attributes("aria-label")).toContain("24 hour segments");
    expect(wrapper.find(".trial-indicator").text()).toContain(
      new Date(deadline).toLocaleString(undefined, {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }),
    );
  });

  test.each([
    [14, "green"],
    [8, "green"],
    [7, "orange"],
    [4, "orange"],
    [3, "orange"],
  ])("trial countdown uses %s days and the %s band", async (days, tone) => {
    const trial = overview({
      entitlement: { state: "trial", source: "trial", notAfter: Date.now() + days * 86_400_000 },
    });
    const { wrapper } = await render(
      stateFor({ overview: trial, entitlement: trial.entitlement }),
      {},
      { view: "overview" },
    );
    expect(wrapper.findAll(".trial-indicator__segment")).toHaveLength(14);
    expect(wrapper.findAll(".trial-indicator__segment--filled")).toHaveLength(days);
    expect(wrapper.find(".trial-indicator__track").classes()).toContain(`trial-indicator__track--${tone}`);
  });

  test("a trial within its final day uses hourly segments", async () => {
    const trial = overview({
      entitlement: { state: "trial", source: "trial", notAfter: Date.now() + 23 * 60 * 60_000 },
    });
    const { wrapper } = await render(
      stateFor({ overview: trial, entitlement: trial.entitlement }),
      {},
      { view: "overview" },
    );
    expect(wrapper.findAll(".trial-indicator__segment")).toHaveLength(24);
    expect(wrapper.find(".trial-indicator").text()).toContain("23h 0mleft");
    expect(wrapper.find(".trial-indicator__track").classes()).toContain("trial-indicator__track--red");
  });

  test("Manage phones keeps the existing Phones navigation", async () => {
    const { wrapper } = await render(stateFor(), {}, { view: "overview", phoneCount: 1 });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Manage phones")!
      .trigger("click");
    expect(wrapper.emitted("navigate-phones")).toHaveLength(1);
    expect(wrapper.emitted("connect-first-phone")).toBeUndefined();
  });

  test("trial lifecycle copy distinguishes the last day and an ended trial", async () => {
    const lastDay = overview({ entitlement: { state: "trial", source: "trial", notAfter: Date.now() + 60_000 } });
    const active = await render(
      stateFor({ overview: lastDay, entitlement: lastDay.entitlement }),
      {},
      { view: "overview" },
    );
    expect(active.wrapper.find(".trial-indicator").text()).toContain("1mleft");

    const ended = overview({ entitlement: { state: "lapsed", source: "trial" } });
    const lapsed = await render(
      stateFor({ overview: ended, entitlement: ended.entitlement }),
      {},
      { view: "overview" },
    );
    expect(lapsed.wrapper.text()).toContain("Trial ended");
    expect(lapsed.wrapper.text()).not.toContain("Subscription ended");
  });

  test("paid overview manages existing phones and never sells another plan", async () => {
    const { wrapper } = await render(stateFor(), {}, { view: "overview", phoneCount: 2 });
    expect(wrapper.text()).toContain("Subscribed");
    expect(wrapper.text()).toContain("Manage phones");
    expect(wrapper.text()).not.toContain("Subscribe monthly");
  });

  test("ready while entitlement is loading does not invent a subscription state or plan action", async () => {
    const { wrapper } = await render(
      {
        phase: "ready",
        ownerEmail: "owner@example.test",
        busy: true,
        needsRecentAuth: false,
        signInAvailable: true,
      },
      {},
      { view: "overview" },
    );
    expect(wrapper.text()).toContain("Loading account…");
    expect(wrapper.text()).toContain("Fetching your account details.");
    expect(wrapper.text()).not.toContain("Account details unavailable");
    expect(wrapper.text()).not.toContain("Retry");
    expect(wrapper.text()).not.toContain("No subscription");
    expect(wrapper.text()).not.toContain("Review plan");
    expect(wrapper.text()).not.toContain("Subscribe");
  });

  test("overview entitlement remains authoritative when the duplicate top-level field is absent", async () => {
    const serverOverview = overview();
    const { wrapper } = await render(
      stateFor({ entitlement: undefined, overview: serverOverview }),
      {},
      { view: "overview", phoneCount: 1 },
    );
    expect(wrapper.text()).toContain("Subscribed");
    expect(wrapper.text()).toContain("Manage phones");
    expect(wrapper.text()).not.toContain("Account details unavailable");
  });

  test("hidden view exposes an active authentication challenge without the account wall", async () => {
    const { wrapper } = await render(stateFor({ auth: authState(), needsRecentAuth: true }), {}, { view: "hidden" });
    expect(wrapper.text()).toContain("Check your email");
    expect(wrapper.text()).not.toContain("Account usage");
    expect(wrapper.text()).not.toContain("Workstation");
  });

  test("with a lapsed recent-auth window, Remove asks for a fresh link with the revoke pinned (plan §7/C2)", async () => {
    const { wrapper, calls } = await render(stateFor({ needsRecentAuth: true }));
    const removeButtons = wrapper.findAll("button").filter((button) => button.text() === "Remove from account");
    await removeButtons[0]!.trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountRevoke")).toBe(false);
    const signIn = calls.find((call) => call.method === "accountBeginSignIn");
    expect((signIn?.payload as AnyState)?.purpose).toBe("revoke-device");
    expect((signIn?.payload as AnyState)?.email).toBe("owner@example.test");
    // The installation this Remove button is FOR, packed so the backend can perform the exact same
    // revoke once the identity is proved (`decodeRevokeTarget` in `account-manager.ts`) — not whatever
    // is clicked next.
    expect(JSON.parse((signIn?.payload as AnyState)?.offerId as string)).toEqual(["installation", "inst-1"]);
  });

  test("removing with no remembered owner email opens an action-specific sign-in and keeps the target", async () => {
    const { wrapper, calls } = await render(stateFor({ ownerEmail: undefined, needsRecentAuth: true }));
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Remove from account")!
      .trigger("click");
    expect(wrapper.text()).toContain("Confirm your email to remove this desktop");
    await wrapper.find(".account-auth--requested input").setValue("owner@example.test");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Send confirmation link")!
      .trigger("click");
    await flushPromises();
    const signIn = calls.find((call) => call.method === "accountBeginSignIn");
    expect(signIn?.payload).toMatchObject({ email: "owner@example.test", purpose: "revoke-device" });
    expect(JSON.parse((signIn?.payload as AnyState).offerId)).toEqual(["installation", "inst-1"]);
  });

  test("starting a trial with no remembered owner email asks for it instead of dead-ending", async () => {
    const lapsed = overview({ entitlement: { state: "unbound", source: "trial" } });
    const { wrapper, calls } = await render(
      stateFor({ ownerEmail: undefined, needsRecentAuth: true, overview: lapsed, entitlement: lapsed.entitlement }),
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Start 14-day trial")!
      .trigger("click");
    expect(wrapper.text()).toContain("Confirm your email to start the trial");
    expect(calls.some((call) => call.method === "accountStartTrial")).toBe(false);
  });

  test("checkout opens in the main process and its private copy action never reveals the URL", async () => {
    const trial = overview({ entitlement: { state: "trial", source: "trial", notAfter: NOW + 3 * 86_400_000 } });
    const { wrapper, calls } = await render(stateFor({ overview: trial, entitlement: trial.entitlement }));
    const subscribe = wrapper.findAll("button").find((button) => button.text().startsWith("Subscribe monthly"))!;
    await subscribe.trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountOpenCheckout")?.payload).toEqual({
      offerId: "personal-monthly",
    });
    expect(wrapper.html()).not.toContain("http");
    const copy = wrapper.findAll("button").find((button) => button.text() === "Copy checkout link");
    expect(copy).toBeDefined();
    await copy!.trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountCopyCheckoutUrl")).toBe(true);
    expect(wrapper.text()).toContain("Checkout link copied");
    expect(wrapper.html()).not.toContain("http");
  });

  test("a pending checkout remains visible and only retries the same request", async () => {
    const trial = overview({ entitlement: { state: "trial", source: "trial", notAfter: NOW + 3 * 86_400_000 } });
    const checkout = vi.fn(async () => "pending");
    const { wrapper } = await render(stateFor({ overview: trial, entitlement: trial.entitlement }), {
      accountOpenCheckout: checkout,
    });
    const subscribe = wrapper.findAll("button").find((button) => button.text().startsWith("Subscribe monthly"))!;

    await subscribe.trigger("click");
    await flushPromises();

    expect(wrapper.find(".account-note--warn").text()).toContain("A checkout request is still pending");
    expect(wrapper.find(".account-error").exists()).toBe(false);
    expect((subscribe.element as HTMLButtonElement).disabled).toBe(true);

    const retry = wrapper.findAll("button").find((button) => button.text() === "Retry this checkout")!;
    await retry.trigger("click");
    await flushPromises();
    expect(checkout).toHaveBeenCalledTimes(2);
    expect(checkout).toHaveBeenNthCalledWith(1, { offerId: "personal-monthly" });
    expect(checkout).toHaveBeenNthCalledWith(2, { offerId: "personal-monthly" });
  });

  test("plan buttons disable immediately while checkout is being requested", async () => {
    const trial = overview({ entitlement: { state: "trial", source: "trial", notAfter: NOW + 3 * 86_400_000 } });
    let resolveCheckout!: (outcome: "opened") => void;
    const checkoutResponse = new Promise<"opened">((resolve) => {
      resolveCheckout = resolve;
    });
    const { wrapper } = await render(stateFor({ overview: trial, entitlement: trial.entitlement }), {
      accountOpenCheckout: async () => checkoutResponse,
    });
    const subscribe = wrapper.findAll("button").find((button) => button.text().startsWith("Subscribe monthly"))!;

    await subscribe.trigger("click");
    expect(wrapper.text()).toContain("Preparing checkout…");
    expect((subscribe.element as HTMLButtonElement).disabled).toBe(true);

    resolveCheckout("opened");
    await flushPromises();
    expect((subscribe.element as HTMLButtonElement).disabled).toBe(false);
  });

  test("with no owner session, Subscribe still opens checkout directly (I3: installation-authorized)", async () => {
    // Billing is authorized server-side against this desktop's OWN active installation record, not a
    // live owner session — the Subscribe/Portal buttons only render once the machine is enrolled
    // (`phase === 'ready'`), so there is no need to detour through a fresh owner sign-in first.
    const trial = overview({ entitlement: { state: "trial", source: "trial", notAfter: NOW + 3 * 86_400_000 } });
    const { wrapper, calls } = await render(
      stateFor({ needsRecentAuth: true, overview: trial, entitlement: trial.entitlement }),
    );
    const subscribe = wrapper.findAll("button").find((button) => button.text().startsWith("Subscribe monthly"))!;
    await subscribe.trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountOpenCheckout")?.payload).toEqual({
      offerId: "personal-monthly",
    });
    expect(calls.some((call) => call.method === "accountBeginSignIn")).toBe(false);
  });

  test("with no owner session, the portal button still opens the portal directly (I3)", async () => {
    const { wrapper, calls } = await render(stateFor({ needsRecentAuth: true }));
    const portal = wrapper.findAll("button").find((button) => button.text() === "Manage billing")!;
    await portal.trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountOpenBillingPortal")).toBe(true);
    expect(calls.some((call) => call.method === "accountBeginSignIn")).toBe(false);
  });

  test("the billing portal is a fresh request every time", async () => {
    const { wrapper, calls } = await render(stateFor());
    const portal = wrapper.findAll("button").find((button) => button.text() === "Manage billing")!;
    await portal.trigger("click");
    await portal.trigger("click");
    await flushPromises();
    expect(calls.filter((call) => call.method === "accountOpenBillingPortal")).toHaveLength(2);
  });

  test("the login email and the billing email are visibly different things", async () => {
    const { wrapper } = await render(stateFor());
    expect(wrapper.text()).toContain("LOGIN email only");
    expect(wrapper.text()).toContain("billing email is changed in the billing portal");
  });

  test("notices render from their KIND, are dismissible, and never link to a checkout", async () => {
    const withNotice = overview({
      notices: [{ noticeId: "n1", kind: "trial-ending-3d", effectiveAt: NOW, createdAt: NOW }],
    });
    const { wrapper, calls } = await render(stateFor({ overview: withNotice, entitlement: withNotice.entitlement }));
    expect(wrapper.text()).toContain("Trial ends in 3 days");
    const notice = wrapper.find(".account-notice");
    expect(notice.text()).not.toMatch(/[€$£]/);
    await notice.find("button").trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountAcknowledgeNotice")?.payload).toEqual({ noticeId: "n1" });
  });

  test("the support reference is shown and copyable", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const { wrapper } = await render(stateFor());
    expect(wrapper.text()).toContain("STR-1-ABCDEFGHJKMN");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Copy")!
      .trigger("click");
    expect(writeText).toHaveBeenCalledWith("STR-1-ABCDEFGHJKMN");
  });

  test("a stale proof hides the destructive controls behind another link", async () => {
    const { wrapper, calls } = await render(stateFor({ needsRecentAuth: true }));
    expect(wrapper.text()).toContain("confirm it is you");
    expect(wrapper.text()).not.toContain("Change login email");
    expect(wrapper.findAll("input[type='password']")).toHaveLength(0);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Confirm it is you")!
      .trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
      email: "owner@example.test",
      purpose: "reauth",
    });
  });

  test("a login-address change is described as WAITING, never as done", async () => {
    const { wrapper } = await render(stateFor({ pendingEmailChange: { email: "new@example.test", requestedAt: NOW } }));
    expect(wrapper.text()).toContain("waiting to be confirmed");
    expect(wrapper.text()).toContain("new@example.test");
    expect(wrapper.text()).toContain("keeps its current login address");
    // AND WHICH ADDRESS TO USE AFTERWARDS. Phase 0 rows 39 and 40: applying the change ends the
    // session that asked for it, and the old address then signs in to a brand-new empty account
    // rather than being told it moved. Without this sentence the honest refusal that follows
    // (`account-mismatch`) reads as the account having disappeared.
    expect(wrapper.text()).toContain("the new address is the one to sign in with");
  });

  test("the change-email copy says the OLD address keeps working until the link is opened", async () => {
    const { wrapper } = await render(stateFor());
    expect(wrapper.text()).toContain("strIDEterm emails the NEW address");
    expect(wrapper.text()).toContain("current login keeps working until then");
  });

  test("signing out with phones attached warns that they will be disconnected", async () => {
    const { wrapper } = await render(stateFor());
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Sign out of this desktop")!
      .trigger("click");
    expect(wrapper.text()).toContain("Any phones paired to this desktop will disconnect");
    expect(wrapper.text()).toContain("Local terminals keep working");
  });

  test("the account email stays visible and masked email is never used to reauthenticate", async () => {
    const { wrapper, calls } = await render(
      stateFor({
        ownerEmail: undefined,
        needsRecentAuth: true,
        overview: overview({ accountDisplay: "o***@example.test" }),
      }),
    );
    expect(wrapper.text()).toContain("Account o***@example.test");
    expect(wrapper.text()).toContain("Email partly hidden for privacy");
    expect((wrapper.find('input[autocomplete="username"]').element as HTMLInputElement).value).toBe("");
    await wrapper.find('input[autocomplete="username"]').setValue("owner@example.test");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Confirm it is you")!
      .trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
      email: "owner@example.test",
      purpose: "reauth",
    });
  });

  test("the login email remembered on this computer is shown in full and prefilled", async () => {
    const { wrapper } = await render(
      stateFor({
        ownerEmail: undefined,
        rememberedOwnerEmail: "owner@example.test",
        needsRecentAuth: true,
        overview: overview({ accountDisplay: "o***@example.test" }),
      }),
    );
    expect(wrapper.text()).toContain("Signed in as owner@example.test");
    expect(wrapper.text()).toContain("Login email remembered on this computer");
    expect(wrapper.text()).not.toContain("Email partly hidden for privacy");
    expect((wrapper.find('input[autocomplete="username"]').element as HTMLInputElement).value).toBe(
      "owner@example.test",
    );
  });

  test("a remembered address is confirmed in the form, never sent a link unasked", async () => {
    const { wrapper, calls } = await render(
      stateFor({
        ownerEmail: undefined,
        rememberedOwnerEmail: "owner@example.test",
        needsRecentAuth: true,
        overview: overview({ entitlement: { state: "unbound", source: "trial" }, accountDisplay: "o***@example.test" }),
        entitlement: { state: "unbound", source: "trial" },
      }),
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Start 14-day trial")!
      .trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountBeginSignIn")).toBe(false);
    expect(wrapper.text()).toContain("Confirm your email to start the trial");

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Send confirmation link")!
      .trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
      email: "owner@example.test",
      purpose: "trial",
    });
  });

  test("a notice about the remembered address is shown and can be dismissed", async () => {
    const { wrapper, calls } = await render(
      stateFor({
        ownerEmail: undefined,
        ownerEmailNotice: {
          kind: "mismatch",
          remembered: "someone@other.test",
          accountDisplay: "o***@example.test",
          at: NOW,
        },
        overview: overview({ accountDisplay: "o***@example.test" }),
      }),
    );
    const notice = wrapper.find(".account-owner-email-notice");
    expect(notice.text()).toContain("someone@other.test");
    expect(notice.text()).toContain("no longer matches this account (o***@example.test)");
    await notice.find("button").trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountDismissOwnerEmailNotice")).toBe(true);
  });

  test("only one destructive confirmation can be open at a time", async () => {
    const { wrapper } = await render(stateFor());
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Sign out of this desktop")!
      .trigger("click");
    expect(wrapper.find(".account-confirm h5").text()).toBe("Sign out of this desktop?");
    await wrapper
      .findAll("button")
      .filter((button) => button.text() === "Delete account")[0]
      .trigger("click");
    expect(wrapper.findAll(".account-confirm h5")).toHaveLength(1);
    expect(wrapper.find(".account-confirm h5").text()).toBe("Delete this account permanently?");
  });

  test("sign-out sends an action-bound confirmation request", async () => {
    const { wrapper, calls, store } = await render(stateFor({ needsRecentAuth: true }));
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Sign out of this desktop")!
      .trigger("click");
    const confirm = wrapper
      .findAll(".account-confirm")
      .find((node) => node.text().includes("Sign out of this desktop?"))!;
    await confirm
      .findAll("button")
      .find((button) => button.text() === "Send confirmation and sign out")!
      .trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
      email: "owner@example.test",
      purpose: "signout-installation",
    });
    expect(calls.some((call) => call.method === "accountSignOut")).toBe(false);

    store.state = { ...store.state, auth: authState({ purpose: "signout-installation" }) };
    await wrapper.vm.$nextTick();
    expect(confirm.text()).toContain("sign out this desktop automatically");
    expect(confirm.text()).not.toContain("Go to sign-in confirmation");
    expect(wrapper.findAll(".account-auth")).toHaveLength(0);
  });

  test("sign-out has an inline spinner and ignores a second press while pending", async () => {
    let release: (() => void) | undefined;
    let submits = 0;
    const { wrapper } = await render(stateFor(), {
      accountSignOut: () => {
        submits += 1;
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Sign out of this desktop")!
      .trigger("click");
    const confirm = wrapper
      .findAll(".account-confirm")
      .find((node) => node.text().includes("Sign out of this desktop?"))!;
    const submit = confirm.findAll("button").find((button) => button.text().includes("Sign out of this desktop"))!;
    await submit.trigger("click");
    expect(submit.find(".button-spinner").exists()).toBe(true);
    await submit.trigger("click");
    expect(submits).toBe(1);
    release!();
    await flushPromises();
    expect(submit.find(".button-spinner").exists()).toBe(false);
  });

  test("a stale sign-out proof keeps its refusal inline and offers reauthentication", async () => {
    const { wrapper } = await render(stateFor(), {
      accountSignOut: async () => {
        throw new Error("account callable refused: requires-recent-login");
      },
    });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Sign out of this desktop")!
      .trigger("click");
    const confirm = wrapper
      .findAll(".account-confirm")
      .find((node) => node.text().includes("Sign out of this desktop?"))!;
    await confirm
      .findAll("button")
      .find((button) => button.text().includes("Sign out of this desktop"))!
      .trigger("click");
    await flushPromises();
    expect(confirm.find(".account-error--inline").text()).toContain("Confirm it is you again");
    expect(confirm.text()).toContain("Send confirmation and sign out");
    expect(wrapper.find(".account-tab > .account-error").exists()).toBe(false);
  });

  test("a backend sign-in refusal arriving later appears inside the open confirmation", async () => {
    const { wrapper, store } = await render(stateFor());
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Sign out of this desktop")!
      .trigger("click");
    store.state = { ...store.state, lastError: "requires-recent-login" };
    await wrapper.vm.$nextTick();
    const confirm = wrapper
      .findAll(".account-confirm")
      .find((node) => node.text().includes("Sign out of this desktop?"))!;
    expect(confirm.find(".account-error--inline").text()).toContain("Confirm it is you again");
    expect(confirm.text()).toContain("Send confirmation and sign out");
    expect(wrapper.find(".account-tab > .account-error").exists()).toBe(false);
  });

  test("deleting needs a fresh proof of identity as well as the phrase", async () => {
    const { wrapper } = await render(stateFor({ needsRecentAuth: true }));
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Delete account")!
      .trigger("click");
    const confirm = wrapper.find(".account-confirm--danger");
    expect(confirm.text()).toContain("automatically");
    await confirm.find("input").setValue("DELETE MY ACCOUNT");
    const sendConfirmation = confirm
      .findAll("button")
      .find((entry) => entry.text() === "Send confirmation and delete account")!;
    expect(sendConfirmation.attributes("disabled")).toBeUndefined();
    expect(confirm.findAll("button").some((entry) => entry.text() === "Delete account")).toBe(false);
  });

  test("deleting requires the exact phrase before the button is usable", async () => {
    const { wrapper, calls } = await render(stateFor());
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Delete account")!
      .trigger("click");
    const confirm = wrapper.find(".account-confirm--danger");
    const button = confirm.findAll("button").find((entry) => entry.text() === "Delete account")!;
    expect(button.attributes("disabled")).toBeDefined();

    await confirm.find("input").setValue("DELETE MY ACCOUNT");
    expect(button.attributes("disabled")).toBeUndefined();
    await button.trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountDelete")?.payload).toEqual({
      confirmationPhrase: "DELETE MY ACCOUNT",
    });
  });

  test("deletion sends the exact phrase with the chosen action before email is requested", async () => {
    const { wrapper, calls } = await render(stateFor({ needsRecentAuth: true }));
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Delete account")!
      .trigger("click");
    const panel = wrapper.find(".account-confirm--danger");
    await panel.find("input[type='text']").setValue("DELETE MY ACCOUNT");
    await panel
      .findAll("button")
      .find((button) => button.text() === "Send confirmation and delete account")!
      .trigger("click");
    await flushPromises();
    expect(calls.find((call) => call.method === "accountBeginSignIn")?.payload).toEqual({
      email: "owner@example.test",
      purpose: "delete-account",
      confirmationPhrase: "DELETE MY ACCOUNT",
    });
    expect(wrapper.findAll(".account-auth")).toHaveLength(0);
  });

  test.each(["signout-installation", "delete-account"])(
    "keeps %s confirmation beside its selected action",
    async (purpose) => {
      const { wrapper, calls, store } = await render(stateFor({ needsRecentAuth: true }));
      await wrapper
        .findAll("button")
        .find(
          (button) => button.text() === (purpose === "delete-account" ? "Delete account" : "Sign out of this desktop"),
        )!
        .trigger("click");
      store.state = { ...store.state, auth: authState({ phase: "awaiting-confirmation", purpose }) };
      await wrapper.vm.$nextTick();
      const panel =
        purpose === "delete-account"
          ? wrapper.find(".account-confirm--danger")
          : wrapper.findAll(".account-confirm").find((node) => node.text().includes("Sign out of this desktop?"))!;
      expect(wrapper.findAll(".account-auth")).toHaveLength(0);
      expect(panel.text()).toContain("automatically");
      const cancel = panel.findAll("button").find((button) => button.text() === "Cancel confirmation")!;
      await cancel.trigger("click");
      expect(calls.some((call) => call.method === "accountCancelSignIn")).toBe(true);
    },
  );

  test("shows inline completion status while an action-bound email is being validated", async () => {
    const { wrapper } = await render(
      stateFor({
        needsRecentAuth: true,
        auth: authState({ phase: "verifying", purpose: "signout-installation" }),
      }),
    );
    expect(wrapper.findAll(".account-auth")).toHaveLength(0);
    expect(wrapper.text()).toContain("signing out of this desktop");
  });

  test("restores the selected action panel and disclosure when reopened with a pending action link", async () => {
    const { wrapper } = await render(
      stateFor({ needsRecentAuth: true, auth: authState({ purpose: "delete-account" }) }),
    );
    expect(wrapper.find("details.account-disclosure--danger").attributes("open")).toBeDefined();
    expect(wrapper.find(".account-confirm--danger").text()).toContain("Confirm the link");
    expect(wrapper.findAll(".account-auth")).toHaveLength(0);
  });

  test("switching from armed deletion to sign-out cancels the deletion intent first", async () => {
    const { wrapper, calls, store } = await render(stateFor({ needsRecentAuth: true }));
    await wrapper.findAll(".account-action-choice")[1]!.find("button").trigger("click");
    store.state = { ...store.state, auth: authState({ purpose: "delete-account" }) };
    await wrapper.vm.$nextTick();
    await wrapper.findAll(".account-action-choice")[0]!.find("button").trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.method === "accountCancelSignIn")).toBe(true);
    store.state = { ...store.state, auth: undefined };
    await wrapper.vm.$nextTick();
    expect(
      wrapper
        .findAll(".account-confirm")
        .find((panel) => panel.text().includes("Sign out of this desktop?"))
        ?.exists(),
    ).toBe(true);
    expect(wrapper.find(".account-confirm--danger").exists()).toBe(false);
  });

  test("accepted deletion replaces the form and all repeat action controls", async () => {
    const { wrapper } = await render(
      stateFor({
        accountAction: { kind: "delete-account", status: "submitted", providerCancellationRequired: true },
      }),
    );
    expect(wrapper.find(".account-confirm--danger").text()).toContain("Account deletion submitted");
    expect(wrapper.find(".account-confirm--danger").text()).toContain(
      "Subscription cancellation is still being processed",
    );
    expect(wrapper.find(".account-confirm--danger input").exists()).toBe(false);
    expect(wrapper.findAll("button").some((button) => button.text().includes("Send confirmation and delete"))).toBe(
      false,
    );
    expect(wrapper.findAll(".account-action-choice")).toHaveLength(0);
  });

  test("a refusal is shown in OUR words, never the server's", async () => {
    const { wrapper, store } = await render(stateFor());
    store.actionError = "installation-limit";
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("maximum number of desktops");
  });

  test("a failure behind TLS inspection says so, and a plain network failure keeps its sentence", async () => {
    const { wrapper, store } = await render(stateFor());
    store.actionError = "network-tls";
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".account-error").text()).toContain("intercepting encrypted connections");
    store.actionError = "network";
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".account-error").text()).toBe("Could not reach the account service. Check your connection.");
  });

  test("every account error code has copy of its own, not the generic fallback", async () => {
    // THE FALLBACK IS THE BUG THIS CATCHES. A code with no entry renders as "That did not work. Try
    // again." — which is advice for a transient failure and wrong for every one of these: a cap, a
    // billing URL this desktop refused, and an installation whose own sign-in is gone are each fixed
    // by doing one specific thing. Three of them landed on the fallback before it was total.
    const { wrapper, store } = await render(stateFor());
    const generic = await (async () => {
      store.actionError = "unknown";
      await wrapper.vm.$nextTick();
      return wrapper.find(".account-error").text();
    })();
    for (const code of ACCOUNT_ERROR_CODES) {
      if (code === "unknown") continue;
      store.actionError = code;
      await wrapper.vm.$nextTick();
      const shown = wrapper.find(".account-error").text();
      expect(shown, `no copy for "${code}"`).not.toBe(generic);
      expect(shown.length, `empty copy for "${code}"`).toBeGreaterThan(0);
    }
  });

  test("the three device caps say three different things", async () => {
    // They are fixed in three different places — this account's desktops, this account's phones,
    // this one desktop's phones — so collapsing them sends somebody to the wrong screen. The desktop
    // transport is what turns the server's `cap` into these three codes.
    const { wrapper, store } = await render(stateFor());
    const shown = new Set<string>();
    for (const code of ["installation-limit", "mobile-device-limit", "pairing-device-limit"] as const) {
      store.actionError = code;
      await wrapper.vm.$nextTick();
      shown.add(wrapper.find(".account-error").text());
    }
    expect(shown.size).toBe(3);
  });

  test("a deployment with no merchant offers no checkout and says so", async () => {
    const unconfigured = overview({ billingConfigured: false, offers: [] });
    const { wrapper } = await render(stateFor({ overview: unconfigured, entitlement: unconfigured.entitlement }));
    expect(wrapper.text()).toContain("Subscriptions are not available in this build");
    expect(wrapper.text()).not.toContain("Subscribe monthly");
  });

  test("a payment service refusal gets actionable copy", async () => {
    const { wrapper, store } = await render(stateFor());
    store.actionError = "provider-unavailable";
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".account-error").text()).toBe(
      "The payment service could not prepare the payment page. Try again later.",
    );
  });
});
