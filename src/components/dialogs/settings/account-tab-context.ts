import { inject, type ComputedRef, type InjectionKey, type Ref } from "vue";
import type { useAccountStore } from "../../../stores/account.js";
import type { useAccountCopy } from "./account-copy.js";

/** Values and actions the Account page itself owns that its parts read. */
interface AccountTabState {
  props: { readonly view: "overview" | "account" | "hidden"; readonly phoneCount: number; readonly visible: boolean };
  auth: ComputedRef<ReturnType<typeof useAccountStore>["auth"]>;
  requestedAuth: Ref<{ purpose: "trial" | "revoke-device"; offerId?: string; title: string } | null>;
  phase: ComputedRef<ReturnType<typeof useAccountStore>["state"]["phase"]>;
  account: ReturnType<typeof useAccountStore>;
  intent: Ref<"enrol-with-trial" | "enrol" | "recover-uid">;
  email: Ref<string>;
  busy: ComputedRef<boolean>;
  act: (_name: string, _action: () => Promise<unknown> | unknown) => Promise<void>;
  submitContinue: () => unknown;
  pendingAction: Ref<string | null>;
  entitlement: ComputedRef<NonNullable<ReturnType<typeof useAccountStore>["overview"]>["entitlement"] | undefined>;
  emit: {
    (_event: "navigate-phones"): void;
    (_event: "navigate-account"): void;
    (_event: "connect-first-phone"): void;
  };
  confirmNextStepCopy: ComputedRef<string>;
  confirmButtonLabel: ComputedRef<string>;
  signInNextStepCopy: ComputedRef<string>;
  showPaste: Ref<boolean>;
  pastedLink: Ref<string>;
  submitPastedLink: () => unknown;
  overview: ComputedRef<ReturnType<typeof useAccountStore>["overview"]>;
  startPurchase: (_offerId: string) => unknown;
  startTrialFlow: () => unknown;
  retryPendingCheckout: () => unknown;
  copyCheckoutLink: () => unknown;
  checkoutLinkCopied: Ref<boolean>;
  startPortal: () => unknown;
  showSignOut: Ref<boolean>;
  showDelete: Ref<boolean>;
  signOutConfirmation: ComputedRef<boolean>;
  deleteConfirmation: ComputedRef<boolean>;
  acceptedDeletion: ComputedRef<boolean>;
  openSignOut: () => unknown;
  openDelete: () => unknown;
  needsReauth: ComputedRef<boolean>;
  closeSignOut: () => unknown;
  requestSignOutReauth: () => unknown;
  submitSignOut: () => unknown;
  confirmationPhrase: Ref<string>;
  closeDelete: () => unknown;
  requestDeleteReauth: () => unknown;
  submitDelete: () => unknown;
}

export type AccountTabContext = AccountTabState &
  Pick<
    ReturnType<typeof useAccountCopy>,
    | "completingPurpose"
    | "trialEndingSoon"
    | "trialEnded"
    | "countdownTone"
    | "trialCountdown"
    | "finiteAccessExpired"
    | "stateCopy"
    | "bootstrapPreparing"
    | "signInUnavailableReason"
    | "countdownDeadline"
    | "endedFiniteAccess"
    | "accessEnded"
    | "countdownAmount"
    | "countdownUnit"
    | "formatDateTime"
    | "endedTrialDeadline"
    | "countdownUsesHours"
    | "countdownSegmentsTotal"
    | "countdownSegmentsFilled"
    | "cancellationAt"
    | "cancellationCountdown"
    | "formatDate"
    | "hasActiveHostedAccess"
    | "openPhones"
    | "expiresInMinutes"
    | "resendInSeconds"
    | "rememberedOwnerEmail"
    | "canChoosePlan"
    | "canStartTrial"
    | "trialIneligibilityMessage"
    | "errorMessage"
  >;

export const accountTabContextKey: InjectionKey<AccountTabContext> = Symbol("account-tab");

/** The context SettingsAccountTab provides to its parts. */
export function useAccountTabContext(): AccountTabContext {
  return inject(accountTabContextKey)!;
}
