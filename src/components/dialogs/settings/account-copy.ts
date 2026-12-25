import { computed, ref, watch } from "vue";
import { NETWORK_TLS_UNTRUSTED_COPY } from "../../../lib/network-error-copy.js";
import { MOBILE_TRIAL_WARNING_WINDOW_MS } from "../../../lib/mobile-access-warning.js";
import type { useAccountStore } from "../../../stores/account.js";
import type { ComputedRef, Ref } from "vue";

interface Deps {
  props: { readonly view: "overview" | "account" | "hidden"; readonly phoneCount: number; readonly visible: boolean };
  emit: {
    (_event: "navigate-phones"): void;
    (_event: "navigate-account"): void;
    (_event: "connect-first-phone"): void;
  };
  account: ReturnType<typeof useAccountStore>;
  email: Ref<string>;
  copiedReference: Ref<boolean>;
  nowMs: Ref<number>;
  busy: ComputedRef<boolean>;
  overview: ComputedRef<ReturnType<typeof useAccountStore>["overview"]>;
  entitlement: ComputedRef<NonNullable<ReturnType<typeof useAccountStore>["overview"]>["entitlement"] | undefined>;
  auth: ComputedRef<ReturnType<typeof useAccountStore>["auth"]>;
}

/** The words and figures the Account page derives from the account state: notices, errors, dates, countdowns. */
export function useAccountCopy(deps: Deps) {
  const { props, emit, account, email, copiedReference, nowMs, busy, overview, entitlement, auth } = deps;

  const onlineBootstrap = computed(() => account.onlineBootstrap);
  const bootstrapError = computed(() =>
    onlineBootstrap.value.phase === "failed" || onlineBootstrap.value.phase === "cache-warning"
      ? onlineBootstrap.value.error
      : null,
  );
  const bootstrapPreparing = computed(() => onlineBootstrap.value.phase === "downloading");
  const bootstrapTitle = computed(() => {
    if (!bootstrapError.value) return "";
    if (bootstrapError.value.stage === "verify") return "Online services configuration could not be verified";
    if (bootstrapError.value.stage === "persist") return "Online services configuration could not be saved";
    return "Online services configuration could not be downloaded";
  });
  const bootstrapErrorCode = computed(() => {
    const error = bootstrapError.value;
    if (!error) return "";
    return [error.code ?? error.refusal ?? error.category, error.status === undefined ? "" : `HTTP ${error.status}`]
      .filter(Boolean)
      .join(" · ");
  });
  const bootstrapRetrySeconds = computed(() => {
    if (onlineBootstrap.value.phase !== "failed" && onlineBootstrap.value.phase !== "cache-warning") return 0;
    const retryAt = onlineBootstrap.value.retryAt;
    if (retryAt === undefined) return 0;
    return Math.max(0, Math.ceil((retryAt - nowMs.value) / 1000));
  });
  const bootstrapHelp = computed(() => {
    const error = bootstrapError.value;
    if (!error) return "";
    if (error.stage === "verify") {
      return "This response did not pass the app's security checks. It was not used. Update strIDEterm if a newer version is available.";
    }
    if (error.stage === "persist") {
      return "The configuration was downloaded but could not be saved on this computer. Check available disk space and folder permissions, then try again.";
    }
    if (error.category === "not-configured") {
      return "This version does not have online configuration set up. Install a supported current version of strIDEterm.";
    }
    if (error.category === "http" && error.status === 404) {
      return "The configuration was not found at this address. This may be a publishing problem.";
    }
    if (error.category === "http" && error.status === 429) {
      return "The server is temporarily limiting requests. Wait for the retry time shown below, then try again.";
    }
    if (error.category === "http" && error.status !== undefined && error.status >= 500) {
      return "The configuration server is temporarily unavailable. Try again later.";
    }
    if (error.category === "redirect")
      return "This address redirected the request, which strIDEterm does not follow for security.";
    if (error.category === "tls")
      return "Check the computer's date and time, or ask your network administrator about HTTPS inspection.";
    if (error.category === "invalid-response") {
      return "The server did not return valid configuration data. A proxy sign-in page can sometimes cause this; ask your network administrator if needed.";
    }
    if (
      error.category === "dns" ||
      error.category === "timeout" ||
      error.category === "connection-refused" ||
      error.category === "connection-reset" ||
      error.category === "network"
    ) {
      return "Check your internet connection. A company firewall or proxy may restrict this HTTPS address; ask your network administrator if needed.";
    }
    return "Check your connection and try again later.";
  });
  const bootstrapDetailsCopied = ref(false);
  const bootstrapCopyFailed = ref(false);
  // The consumed link is cleared before registration finishes; keep progress until the operation ends.
  const completingPurpose = ref<string | null>(null);
  watch(
    () => [account.auth, account.state.busy] as const,
    ([attempt, working]) => {
      if (attempt?.phase === "verifying") completingPurpose.value = attempt.purpose;
      else if (!working) completingPurpose.value = null;
    },
    { immediate: true, flush: "sync" },
  );
  const completionMessage = computed(() => {
    if (completingPurpose.value === "signout-installation")
      return "We are verifying your email and signing out of this desktop.";
    if (completingPurpose.value === "delete-account")
      return "We are verifying your email and permanently deleting the account.";
    if (completingPurpose.value === "enrol-with-trial") {
      return "We are verifying your email, registering this computer and activating your free trial.";
    }
    if (completingPurpose.value === "enrol") return "We are verifying your email and registering this computer.";
    if (completingPurpose.value === "recover-uid") {
      return "We are verifying your email and restoring this computer's enrolment.";
    }
    return "We are verifying your email and completing your request.";
  });
  const pendingEmailChange = computed(() => account.pendingEmailChange);
  /** The remembered login address, prefilled where one is asked for — prefilled, never sent unasked. */
  const rememberedOwnerEmail = computed(() => account.state.rememberedOwnerEmail ?? "");
  watch(
    rememberedOwnerEmail,
    (remembered) => {
      if (remembered && !email.value) email.value = remembered;
    },
    { immediate: true },
  );
  /**
   * An address a button may send a link to WITHOUT showing a form: the live one, or one the person
   * typed. The untouched remembered prefill is not one — it may be stale, so it is confirmed in the form.
   */
  function addressForImmediateLink(): string {
    if (account.state.ownerEmail) return account.state.ownerEmail;
    return email.value && email.value !== rememberedOwnerEmail.value ? email.value : "";
  }
  const ownerEmailNoticeCopy = computed(() => {
    const notice = account.state.ownerEmailNotice;
    if (!notice) return null;
    if (notice.kind === "changed") {
      return notice.sameAccount
        ? `Your login email changed from ${notice.previous} to ${notice.current}. This computer now remembers the new one.`
        : `This computer was signed in as ${notice.previous} and is now signed in as ${notice.current}, a different account.`;
    }
    if (notice.kind === "mismatch") {
      return `The login email remembered on this computer (${notice.remembered}) no longer matches this account (${notice.accountDisplay}). It was probably changed on another device, so it has been forgotten. Sign in again to remember the current one.`;
    }
    return notice.operation === "read"
      ? "The login email saved on this computer could not be read, so only a partly hidden address can be shown."
      : "The login email could not be saved on this computer. It will be shown only while you are signed in.";
  });
  const trialDeadline = computed(() => {
    const deadline = entitlement.value?.notAfter;
    return entitlement.value?.state === "trial" &&
      entitlement.value?.source === "trial" &&
      typeof deadline === "number" &&
      Number.isFinite(deadline) &&
      deadline > 0
      ? deadline
      : null;
  });
  const finiteAccessDeadline = computed(() => {
    const source = entitlement.value?.source;
    const deadline = entitlement.value?.notAfter;
    return (entitlement.value?.state === "active" || entitlement.value?.state === "lapsed") &&
      (source === "operator" || source === "incident") &&
      typeof deadline === "number" &&
      Number.isFinite(deadline) &&
      deadline > 0
      ? deadline
      : null;
  });
  const countdownDeadline = computed(() => trialDeadline.value ?? finiteAccessDeadline.value);
  const endedTrialDeadline = computed(() => {
    const deadline = entitlement.value?.notAfter;
    return endedTrial.value && typeof deadline === "number" && Number.isFinite(deadline) && deadline > 0
      ? deadline
      : null;
  });
  const trialExpired = computed(() => trialDeadline.value !== null && trialDeadline.value <= nowMs.value);
  const endedTrial = computed(() => entitlement.value?.state === "lapsed" && entitlement.value.source === "trial");
  const trialEnded = computed(() => trialExpired.value || endedTrial.value);
  const finiteAccessExpired = computed(
    () =>
      finiteAccessDeadline.value !== null &&
      (entitlement.value?.state === "lapsed" || finiteAccessDeadline.value <= nowMs.value),
  );
  const endedFiniteAccess = computed(
    () =>
      entitlement.value?.state === "lapsed" &&
      (entitlement.value.source === "operator" || entitlement.value.source === "incident"),
  );
  const accessEnded = computed(() => trialEnded.value || finiteAccessExpired.value || endedFiniteAccess.value);
  const trialEndingSoon = computed(
    () =>
      trialDeadline.value !== null &&
      !trialEnded.value &&
      trialDeadline.value - nowMs.value <= MOBILE_TRIAL_WARNING_WINDOW_MS,
  );
  const countdownDaysLeft = computed(() => {
    if (countdownDeadline.value === null) return null;
    if (accessEnded.value) return 0;
    return Math.max(0, Math.ceil((countdownDeadline.value - nowMs.value) / 86_400_000));
  });
  const countdownRemainingMs = computed(() =>
    countdownDeadline.value === null ? null : Math.max(0, countdownDeadline.value - nowMs.value),
  );
  const countdownUsesHours = computed(
    () => !accessEnded.value && countdownRemainingMs.value !== null && countdownRemainingMs.value <= 86_400_000,
  );
  const countdownAmount = computed(() => {
    if (!countdownUsesHours.value) return String(countdownDaysLeft.value ?? 0);
    const minutes = Math.max(1, Math.ceil((countdownRemainingMs.value || 0) / 60_000));
    const hours = Math.floor(minutes / 60);
    const leftoverMinutes = minutes % 60;
    return hours > 0 ? `${hours}h ${leftoverMinutes}m` : `${leftoverMinutes}m`;
  });
  const countdownUnit = computed(() => {
    if (countdownUsesHours.value) return "left";
    return countdownDaysLeft.value === 1 ? "day left" : "days left";
  });
  const countdownSegmentsTotal = computed(() => (countdownUsesHours.value ? 24 : 14));
  const countdownSegmentsFilled = computed(() => {
    if (accessEnded.value) return 0;
    if (countdownUsesHours.value)
      return Math.min(24, Math.max(1, Math.ceil((countdownRemainingMs.value || 0) / 3_600_000)));
    return Math.min(14, countdownDaysLeft.value ?? 0);
  });
  const trialCountdown = computed(() => trialDeadline.value !== null || endedTrial.value);
  const countdownTone = computed(() => {
    const days = countdownDaysLeft.value;
    if (accessEnded.value || days === 0 || trialEnded.value || countdownUsesHours.value) return "red";
    if (days !== null && days <= 7) return "orange";
    return "green";
  });
  const cancellationAt = computed(() =>
    entitlement.value?.state === "active" && entitlement.value.source === "subscription"
      ? entitlement.value.cancellationAt
      : undefined,
  );
  const cancellationCountdown = computed(() => {
    if (cancellationAt.value === undefined) return null;
    const remainingMs = cancellationAt.value - nowMs.value;
    if (remainingMs <= 0) return { amount: "", unit: "Cancellation is being processed" };
    if (remainingMs >= 86_400_000) {
      const days = Math.ceil(remainingMs / 86_400_000);
      return { amount: String(days), unit: days === 1 ? "day left" : "days left" };
    }
    if (remainingMs >= 3_600_000) {
      const hours = Math.ceil(remainingMs / 3_600_000);
      return { amount: String(hours), unit: hours === 1 ? "hour left" : "hours left" };
    }
    const minutes = Math.ceil(remainingMs / 60_000);
    return { amount: String(minutes), unit: minutes === 1 ? "minute left" : "minutes left" };
  });

  const resendInSeconds = computed(() => {
    if (!auth.value) return 0;
    return Math.max(0, Math.ceil((auth.value.canResendAt - nowMs.value) / 1000));
  });
  const expiresInMinutes = computed(() => {
    if (!auth.value) return 0;
    return Math.max(0, Math.ceil((auth.value.expiresAt - nowMs.value) / 60_000));
  });

  /**
   * Every refusal the page can show, in the user's language rather than the server's.
   *
   * TOTAL OVER `ACCOUNT_ERROR_CODES`, and `SettingsAccountTab.test.ts` asserts it: a code with no
   * entry here renders as `unknown` — "That did not work. Try again." — which is the wrong sentence
   * for every refusal that is not transient.
   */
  const ERROR_COPY: Record<string, string> = {
    "invalid-credentials": "That sign-in is no longer valid. Ask for a new link.",
    "invalid-email": "That does not look like an email address.",
    // Firebase does not reliably distinguish "wrong" from "already used", so neither does this
    // sentence — and it names the one thing that fixes all three. THE THIRD CAUSE IS NOT A GUESS:
    // phase 0 row 26 measured it against the live service, which keeps ONE live sign-in code per
    // address, so asking again — from here or from another computer — kills the link already in the
    // mailbox. Somebody who opens the older message lands here, and "it may already have been used"
    // on its own would be telling them something that did not happen.
    "invalid-code":
      "That link did not work — it may already have been used, or a newer link replaced it. Ask for a new one.",
    "expired-code": "That link has expired. Ask for a new one.",
    "address-mismatch": "The address confirmed in the browser is not the one this link was sent to.",
    "attempt-expired": "That sign-in ran out of time. Start again.",
    // F01. Cancelled, or replaced by a newer link, while it was being checked. Deliberately not the
    // sentence above: nothing ran out of time, and what the person needs to read is about what they did.
    "sign-in-superseded": "That sign-in was cancelled or replaced by a newer one. Use the newest link.",
    "malformed-response":
      "The service answered in a form this app could not read. The request may or may not have gone through; refresh the account page before trying again.",
    "auth-unavailable": "Sign-in is not available in this build right now. Nothing local is affected.",
    "too-many-attempts": "Too many attempts. Wait a few minutes and try again.",
    "requires-recent-login": "Confirm it is you again to do that.",
    "user-disabled": "That account has been disabled.",
    network: "Could not reach the account service. Check your connection.",
    "network-tls": NETWORK_TLS_UNTRUSTED_COPY,
    "not-configured": "This build has no hosted control plane configured.",
    "installation-limit": "This account already has the maximum number of desktops.",
    "mobile-device-limit": "This account already has the maximum number of phones.",
    "pairing-device-limit": "This desktop already has the maximum number of paired phones.",
    "account-mismatch": "That is a different account. Disconnect this installation first, or use the right address.",
    "nothing-to-recover": "This computer is not enrolled on that account, so there is nothing to restore.",
    "billing-unconfigured": "Subscriptions are not available in this build.",
    "no-subscription": "There is no subscription to manage yet.",
    "already-subscribed": "This account already has a subscription.",
    "trial-already-used":
      "This desktop has already used its free trial. Using another account or email will not make it eligible again.",
    "trial-account-has-billing-history": "This account has billing history, so it is not eligible for a free trial.",
    "trial-account-has-active-entitlement":
      "This account already has hosted access, so it is not eligible for a free trial.",
    "checkout-pending": "A checkout is already being prepared. Try again in a moment.",
    "checkout-link-unavailable": "The checkout link is no longer available. Start checkout again.",
    "provider-unavailable": "The payment service could not prepare the payment page. Try again later.",
    "entitlement-required":
      "You need an active mobile plan to use this feature. In Account settings, sign in with an account that has an active plan, or start a free 14-day trial if you are eligible.",
    "daily-limit": "You have sent the most diagnostics reports allowed today. Save the file instead.",
    "not-bound-to-an-account": "This desktop is not enrolled yet. Save the diagnostics to a file instead.",
    "diagnostics-empty": "There is nothing to report yet — this desktop has not done anything hosted.",
    // A fair-use cap this build has no specific name for. The three it does have are above; this is
    // what a bound added on the server after this release reads as, and "a limit" is still true.
    "cap-exceeded": "A limit on this account has been reached. Remove a device and try again.",
    // R14. The billing URL was not HTTPS, or its host is not on the allowlist the signed bootstrap
    // envelope carries. Shown rather than swallowed: a checkout that opened nothing is a payment
    // problem nobody can act on, and this one is not the user's to fix.
    "checkout-url-not-allowed": "This desktop would not open that payment page. Update strIDEterm, then try again.",
    // R12. The installation's own refresh token was rejected while this machine is bound. Minting a
    // new anonymous uid would silently replace the identity every pairing is keyed by, so it is
    // reported and the recovery enrolment is offered instead.
    "installation-identity-lost":
      "This desktop lost its own sign-in for the account. Sign in as the owner to reconnect it.",
    unknown: "That did not work. Try again.",
  };

  /**
   * The refusal to show, from EITHER of the two places one can appear.
   *
   * F09's last bullet. `actionError` is set by the store when an IPC call is rejected — which covers
   * everything the person did — and `state.lastError` is set by the BACKEND when something happened
   * without anybody asking: the attempt expiring, the polling loop meeting an address mismatch, the
   * broker failing. Reading only the first meant those three were invisible: the page went on saying
   * "check your email" for an attempt that had already failed.
   *
   * The action error wins when both are present, because it is the more recent and the more specific.
   */
  const errorMessage = computed(() => {
    const code = account.actionError ?? account.state.lastError ?? "";
    if (code === "checkout-pending" && account.checkoutPendingOfferId !== null) return "";
    return code ? (ERROR_COPY[code] ?? ERROR_COPY.unknown) : "";
  });

  const trialIneligibilityMessage = computed(() => {
    const code = account.state.trialIneligibility;
    return code ? ERROR_COPY[code] : "";
  });

  /** Why no sign-in can be started, in the user's language. Four operator problems, four sentences. */
  const SIGN_IN_UNAVAILABLE_COPY: Record<string, string> = {
    "not-configured": "This build has no hosted control plane configured.",
    "local-origin-missing": "This is a local build and no sign-in broker has been named for it.",
    "local-origin-invalid": "The sign-in broker named for this local build is not a usable address.",
    "environment-unsupported": "This build's environment has no sign-in broker deployed.",
    "environment-unresolved": "This build was started with an environment name it does not recognise.",
    "environment-contradiction":
      "This build declares a dev, qa or prod environment and is also configured with emulator hosts or a plain-HTTP database — one of the two has to go.",
    "environment-mismatch":
      "This data directory was already used for a different environment. Use a separate data directory for this one.",
    "local-endpoint-invalid":
      "This local build names a Firebase emulator or database address that is not on this machine. Local endpoints have to be loopback addresses for the declared demo project.",
  };

  const signInUnavailableReason = computed(() => {
    const code = account.state.signInUnavailableReason;
    return code ? (SIGN_IN_UNAVAILABLE_COPY[code] ?? "") : "";
  });

  /**
   * The copy for each notice kind.
   *
   * The wire carries the KIND, not the prose: a server that sent display strings would be a server
   * that has to be redeployed to fix a typo, and one that could put arbitrary text on this page. None
   * of these mentions a price or links to a checkout — a notice is a status, never a sales prompt.
   */
  const NOTICE_COPY: Record<string, { title: string; body: string }> = {
    "trial-ending-3d": {
      title: "Trial ends in 3 days",
      body: "The hosted features stop then. Everything local stays free.",
    },
    "trial-ending-1d": {
      title: "Trial ends tomorrow",
      body: "The hosted features stop then. Everything local stays free.",
    },
    "trial-ended": {
      title: "Trial ended",
      body: "Pairing, push and the managed relay are off. The desktop app is unaffected.",
    },
    "cap-reached": { title: "Device limit reached", body: "Remove a device below to add another." },
    "payment-issue": { title: "Payment problem", body: "Update the payment method in the billing portal." },
    "access-ended": { title: "Hosted access ended", body: "Your terminals, workspaces and Quick Tunnel keep working." },
  };

  function noticeCopy(kind: string): { title: string; body: string } {
    return NOTICE_COPY[kind] ?? { title: "Account notice", body: "" };
  }

  /** A date, not a countdown: "in 3 days" is a number somebody has to convert back to plan around. */
  function formatDate(epochMs: number | undefined): string {
    if (!epochMs) return "—";
    return new Date(epochMs).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  }

  function formatDateTime(epochMs: number | undefined): string {
    if (!epochMs) return "—";
    return new Date(epochMs).toLocaleString(undefined, {
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
  }

  /**
   * A DAY, never a time of day (plan §8.4).
   *
   * The server composes this from bounded presence and registry data and coarsens it to the UTC day
   * before it leaves — a precise "14:32:07" would be a trace of somebody's working hours, and the
   * question this column exists to answer, "which of these machines can I remove", is answered exactly
   * as well by a date. Rendering the raw value with `toLocaleString` would print a midnight that never
   * happened and quietly imply a precision the number does not have.
   */
  function formatLastSeen(epochMs: number | undefined): string {
    if (!epochMs) return "never";
    return new Date(epochMs).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  const stateCopy = computed(() => {
    const state = entitlement.value?.state;
    if (state === "trial")
      return trialExpired.value ? { title: "Free trial ended", tone: "warn" } : { title: "Free trial", tone: "ok" };
    if (state === "active") {
      return entitlement.value?.source === "subscription"
        ? cancellationAt.value !== undefined
          ? { title: "Cancellation scheduled", tone: "warn" }
          : { title: "Subscribed", tone: "ok" }
        : finiteAccessExpired.value
          ? { title: "Access ended", tone: "warn" }
          : { title: "Active access", tone: "ok" };
    }
    if (state === "past_due") return { title: "Payment problem", tone: "warn" };
    if (state === "lapsed") {
      if (entitlement.value?.source === "trial") return { title: "Trial ended", tone: "warn" };
      return entitlement.value?.source === "operator" || entitlement.value?.source === "incident"
        ? { title: "Access ended", tone: "warn" }
        : { title: "Subscription ended", tone: "warn" };
    }
    if (state === "revoked") return { title: "Access revoked", tone: "warn" };
    if (state === "billing_unconfigured") return { title: "Not available in this build", tone: "muted" };
    if (state === "unbound") return { title: "No plan yet", tone: "muted" };
    return { title: busy.value ? "Loading account…" : "Account details unavailable", tone: "muted" };
  });

  const canChoosePlan = computed(() => {
    const state = entitlement.value?.state;
    return state === "trial" || state === "unbound" || state === "lapsed" || state === "revoked";
  });

  const canStartTrial = computed(() => {
    const state = entitlement.value?.state;
    return state === "unbound" && !account.state.trialIneligibility;
  });

  const hasActiveHostedAccess = computed(() => {
    const state = entitlement.value?.state;
    return state === "trial" || state === "active";
  });

  function openPhones(): void {
    if (props.phoneCount > 0) emit("navigate-phones");
    else emit("connect-first-phone");
  }

  async function copyReference(): Promise<void> {
    const reference = overview.value?.supportReference;
    if (!reference) return;
    await navigator.clipboard.writeText(reference);
    copiedReference.value = true;
    window.setTimeout(() => (copiedReference.value = false), 2000);
  }

  return {
    onlineBootstrap,
    bootstrapPreparing,
    bootstrapTitle,
    bootstrapErrorCode,
    bootstrapRetrySeconds,
    bootstrapHelp,
    bootstrapDetailsCopied,
    bootstrapCopyFailed,
    completingPurpose,
    completionMessage,
    pendingEmailChange,
    rememberedOwnerEmail,
    addressForImmediateLink,
    ownerEmailNoticeCopy,
    countdownDeadline,
    endedTrialDeadline,
    trialEnded,
    finiteAccessExpired,
    endedFiniteAccess,
    accessEnded,
    trialEndingSoon,
    countdownUsesHours,
    countdownAmount,
    countdownUnit,
    countdownSegmentsTotal,
    countdownSegmentsFilled,
    trialCountdown,
    countdownTone,
    cancellationAt,
    cancellationCountdown,
    resendInSeconds,
    expiresInMinutes,
    errorMessage,
    trialIneligibilityMessage,
    signInUnavailableReason,
    noticeCopy,
    formatDate,
    formatDateTime,
    formatLastSeen,
    stateCopy,
    canChoosePlan,
    canStartTrial,
    hasActiveHostedAccess,
    openPhones,
    copyReference,
  };
}
