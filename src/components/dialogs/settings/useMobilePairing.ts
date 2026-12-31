import { computed, nextTick, ref, watch, type ComputedRef, type Ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import { QR_COLORS_FOR_SCANNING, useQrCode } from "../../../composables/useQrCode.js";
import { mobileErrorCopy, mobileResultReasonCopy } from "./mobile-error-copy.js";

export interface ProfileOption {
  id: string;
  name: string;
  color?: string;
}

/**
 * The grants this dialog can hand out.
 *
 * These are the exact ids the desktop's COMMAND_POLICY table maps command types to
 * (electron/backend/mobile/mobile-command-policy.ts) — the list is what a device's `capabilities`
 * ends up containing, and the receiver derives what each command needs from its own type. Before
 * review 2 this dialog offered two coarse grants while the mobile stamped the command TYPE into a
 * `requiredCapability` field the desktop then compared against them, so no legitimately-paired
 * device's commands ever matched. Splitting destructive task actions, read-only status and the
 * WebView session out is the other half of that fix: "may pause a run" and "may throw a run away"
 * are not the same permission, and neither is "may see status" and "may open a live view of the
 * whole remote UI".
 */
export type MobileCapability = Parameters<
  ReturnType<typeof useAppStore>["createMobilePairingInvitation"]
>[0]["capabilities"][number];

// Typed so an id the IPC schema does not know fails the typecheck.
export const CAPABILITY_OPTIONS: Array<{ id: MobileCapability; label: string; title: string }> = [
  {
    id: "notifications",
    label: "Receive notifications",
    title: "Receive alerts from this desktop and mark them read.",
  },
  {
    id: "review.start",
    label: "Start PR reviews",
    title: "Prepare review agents and start reviews of Azure DevOps or GitHub pull requests and GitLab merge requests.",
  },
  { id: "status.read", label: "Read status", title: "See workspace and remote-access status. Read-only." },
  {
    id: "task.control",
    label: "Control tasks",
    title:
      "Pause or resume tasks, edit descriptions, resend instructions and give feedback. Change agents and maximum rounds on idle tasks.",
  },
  {
    id: "task.destructive",
    label: "Stop and reset tasks",
    title: "Stop or reset a running task. This throws work away — grant separately from Control tasks.",
  },
  {
    id: "remote.request",
    label: "Request remote access",
    title: "Ask this desktop to (re)connect its tunnel.",
  },
  {
    id: "remote.webSession",
    label: "Open the remote UI",
    title:
      "Use a shell under your account, manage workspace files and run CI for permitted profiles. The phone can also start, stop and restart Docker containers and Compose groups, view agent hook status, and change Git preferences, tab templates and notifications on this computer.",
  },
];

/** The short authentication string is always this many digits (mobile-crypto.ts `computePairingSas`). */
export const SAS_DIGITS = 8;

export function useMobilePairing(ctx: {
  appStore: ReturnType<typeof useAppStore>;
  props: { profiles: ProfileOption[] };
  activeView: Ref<"overview" | "phones" | "account">;
  nowTick: Ref<number>;
  paused: ComputedRef<boolean>;
  pairingSas: ComputedRef<ReturnType<typeof useAppStore>["mobilePairingSas"]>;
  pairingReady: ComputedRef<boolean>;
  canStartPairing: ComputedRef<boolean>;
  mobileEnabled: ComputedRef<boolean>;
  setEnabled: (_checked: boolean) => Promise<boolean>;
  enableError: Ref<string>;
  sasBlock: ComputedRef<HTMLElement | null>;
  pairingQr: ComputedRef<HTMLElement | null>;
}) {
  const { appStore, props, activeView, nowTick, paused, pairingSas, pairingReady } = ctx;
  const { canStartPairing, mobileEnabled, setEnabled, enableError, sasBlock, pairingQr } = ctx;

  const profileOptions = computed<ProfileOption[]>(() =>
    props.profiles.length > 0 ? props.profiles : [{ id: "default", name: "Default" }],
  );

  /**
   * The code block itself, so it can be brought to the person rather than the other way round.
   *
   * The SAS arrives asynchronously — the phone scans, the handshake completes, and the block appears
   * wherever this tab happens to be scrolled. Which was the complaint: you hold the phone up, it says
   * "compare the code", and the code is somewhere off-screen in a long settings page. Nothing else on
   * this tab steals scroll, and this only fires on the transition into a pending code.
   */
  watch(
    () => pairingSas.value?.deviceId ?? null,
    async (deviceId) => {
      if (!deviceId) return;
      activeView.value = "phones";
      await nextTick();
      sasBlock.value?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      // The code is typed from the phone, so the field is ready to type into immediately.
      const input = sasBlock.value?.querySelector<HTMLInputElement>(".pairing-sas__input");
      if (!input?.disabled) {
        input?.focus({ preventScroll: true });
      }
    },
    { immediate: true },
  );

  /** True while an approve/reject call is in flight, so the three buttons cannot be double-fired. */
  const approvalBusy = ref(false);
  /** A failure from the approval call, shown in place rather than swallowed — see `submitTypedSas`. */
  const approvalError = ref("");
  /** The phone activated in this panel, marked in the device list so the success is not lost among older rows. */
  const justPairedDeviceId = ref<string | null>(null);

  function dismissSas() {
    approvalError.value = "";
    appStore.dismissMobilePairingSas();
  }

  /** What the user has typed from the phone. The expected code is never available in this component. */
  const typedSas = ref("");
  const sasDigitCount = computed(() => typedSas.value.replace(/\D/g, "").length);
  const sasSlotGuide = computed(() => {
    const slots = " ".repeat(sasDigitCount.value).padEnd(SAS_DIGITS, "_");
    return `${slots.slice(0, 4)} ${slots.slice(4)}`;
  });
  // A different pending device — or none, after a dismiss, a rejection or a successful activation —
  // starts from an empty field, so a code typed for one phone is never offered for the next.
  watch(
    () => pairingSas.value?.deviceId ?? null,
    () => {
      typedSas.value = "";
    },
  );
  function onSasInput(event: Event) {
    const input = event.target as HTMLInputElement;
    const raw = input.value;
    const digits = raw.replace(/\D/g, "").slice(0, SAS_DIGITS);
    const formatted = digits.length > 4 ? `${digits.slice(0, 4)} ${digits.slice(4)}` : digits;
    const cursorPosition = (position: number) => {
      const prefix = raw.slice(0, position);
      const before = Math.min(prefix.replace(/\D/g, "").length, digits.length);
      return before + (formatted.length > 4 && (before > 4 || (before === 4 && /\s$/.test(prefix))) ? 1 : 0);
    };
    const start = cursorPosition(input.selectionStart ?? raw.length);
    const end = cursorPosition(input.selectionEnd ?? raw.length);
    const direction = input.selectionDirection ?? undefined;
    typedSas.value = formatted;
    input.value = formatted;
    input.setSelectionRange(start, end, direction);
  }

  const SAS_MISMATCH_COPY =
    "That code does not match this desktop's. If the phone shows a different code, someone else may have used the invitation — choose Mismatch — revoke.";

  /**
   * "Activate" with the code typed from the phone (review 3 §3.6).
   *
   * The error is SHOWN, not logged and forgotten. An activation can fail — the cloud refuses a record it
   * still considers merely claimed, or cannot be reached — and the device then stays inert; a user who
   * pressed the button and saw nothing would reasonably assume pairing had completed. A `sas-mismatch`
   * gets its own copy rather than the generic one, because it is the one refusal that may mean the
   * invitation is in other hands and the user needs to be told what to do.
   */
  async function submitTypedSas() {
    const pending = pairingSas.value;
    if (!pending || approvalBusy.value || sasDigitCount.value !== SAS_DIGITS) return;
    approvalBusy.value = true;
    approvalError.value = "";
    try {
      const result = await appStore.approveMobileDevice(pending.deviceId, typedSas.value);
      if (result.ok) {
        justPairedDeviceId.value = pending.deviceId;
        addPhoneSetupOpen.value = false;
      } else {
        approvalError.value =
          result.reason === "sas-mismatch" ? SAS_MISMATCH_COPY : mobileResultReasonCopy(result.reason, "approve");
      }
    } catch (error) {
      approvalError.value = mobileErrorCopy(error, "approve");
    } finally {
      approvalBusy.value = false;
    }
  }

  /** "Mismatch — revoke", and the same path for any other reason the pairing must not proceed. */
  async function rejectPairing(reason: Parameters<typeof appStore.rejectMobileDevice>[1]) {
    const pending = pairingSas.value;
    if (!pending || approvalBusy.value) return;
    approvalBusy.value = true;
    approvalError.value = "";
    try {
      await appStore.rejectMobileDevice(pending.deviceId, reason);
    } catch (error) {
      approvalError.value = mobileErrorCopy(error, "reject");
    } finally {
      approvalBusy.value = false;
    }
  }

  const pairingProfileIds = computed(() => profileOptions.value.map((p) => p.id));
  const pairingCapabilities = ref<MobileCapability[]>(CAPABILITY_OPTIONS.map((c) => c.id));
  const addPhoneSetupOpen = ref(false);
  const pairingBusy = ref(false);
  const pairingError = ref("");

  /**
   * What the sentence above the button promises — derived from the selection, never hardcoded.
   *
   * The default hands out everything, so the common reading is "all profiles and everything a phone
   * can do". It has to stay honest when somebody opens the disclosure and unticks: a line that said
   * "everything" over a narrowed grant would be worse than the twelve checkboxes it replaced.
   */
  const pairingGrantSummary = computed(() => {
    const profileCount = profileOptions.value.length;
    const capCount = CAPABILITY_OPTIONS.length;
    const profiles =
      pairingProfileIds.value.length >= profileCount
        ? "all profiles"
        : `${pairingProfileIds.value.length} of ${profileCount} profiles`;
    const capabilities =
      pairingCapabilities.value.length >= capCount
        ? "everything a paired phone can do"
        : !pairingCapabilities.value.includes("review.start") && pairingCapabilities.value.length === capCount - 1
          ? "all standard capabilities; starting PR reviews is off"
          : `${pairingCapabilities.value.length} of ${capCount} capabilities`;
    return `${profiles} and ${capabilities}`;
  });

  const activePairing = computed(() => {
    const invitation = appStore.mobilePairingInvitation;
    if (!invitation?.expiresAt) return null;
    return invitation.expiresAt - nowTick.value > 0 ? invitation : null;
  });
  const pairingExpired = computed(() => {
    const invitation = appStore.mobilePairingInvitation;
    return !!invitation?.expiresAt && invitation.expiresAt <= nowTick.value;
  });
  const countdownSeconds = computed(() => {
    const invitation = appStore.mobilePairingInvitation;
    if (!invitation?.expiresAt) return 0;
    return Math.max(0, Math.ceil((invitation.expiresAt - nowTick.value) / 1000));
  });
  const qrPayload = computed(() => (activePairing.value ? JSON.stringify(activePairing.value) : ""));
  /** True from the moment a phone scans the code until the SAS appears or the claim is rejected. */
  const claimInFlight = computed(() => appStore.mobilePairingClaimInFlight === true);
  // Black on white, not the app's pale-on-transparent default: this code is read by a phone camera off
  // a monitor, so it needs real luminance contrast rather than one that matches the dialog. See
  // QR_COLORS_FOR_SCANNING for what the default was doing here.
  //
  // Four pixels per module rather than six, because the whole symbol has to be VISIBLE AT ONCE. At six
  // the ~79-module pairing payload produces a 474px bitmap that does not fit this dialog's scroll area,
  // and a QR with its top finder patterns scrolled out of view cannot be decoded at all — worse than a
  // small one. Generating smaller keeps every module square and identical; sizing the finished image
  // down in CSS would not.
  const { qrDataUrl } = useQrCode(qrPayload, QR_COLORS_FOR_SCANNING, 4);

  async function startPairing() {
    if (!canStartPairing.value || paused.value || pairingBusy.value || pairingSas.value) return;
    if (pairingProfileIds.value.length === 0) {
      pairingError.value = "Select at least one profile.";
      return;
    }
    if (pairingCapabilities.value.length === 0) {
      pairingError.value = "Select at least one capability.";
      return;
    }
    pairingBusy.value = true;
    pairingError.value = "";
    justPairedDeviceId.value = null;
    nowTick.value = Date.now();
    try {
      await appStore.createMobilePairingInvitation({
        profileAllowlist: [...pairingProfileIds.value],
        capabilities: [...pairingCapabilities.value],
      });
      nowTick.value = Date.now();
    } catch (err) {
      pairingError.value = mobileErrorCopy(err, "pair");
    } finally {
      pairingBusy.value = false;
    }
  }

  /**
   * Straight to the QR. The setup is opened only after the attempt, so it is where a failed or expired
   * code offers its retry — opening it first put a second "Pair a phone" click between this and the QR.
   */
  async function addPhone(): Promise<void> {
    await connectFirstPhone();
    if (mobileEnabled.value) addPhoneSetupOpen.value = true;
  }

  async function connectFirstPhone(): Promise<void> {
    activeView.value = "phones";
    await nextTick();
    if (paused.value || !pairingReady.value || !canStartPairing.value || pairingBusy.value || pairingSas.value) return;

    if (!mobileEnabled.value) {
      if (!(await setEnabled(true))) return;
      await nextTick();
      if (!mobileEnabled.value) {
        enableError.value = "Phone pairing is still off. Try turning it on again.";
        return;
      }
    }

    if (!activePairing.value) await startPairing();
    await nextTick();
    pairingQr.value?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }
  async function cancelPairing() {
    addPhoneSetupOpen.value = false;
    await appStore.cancelMobilePairingInvitation();
  }

  return {
    profileOptions,
    approvalBusy,
    approvalError,
    justPairedDeviceId,
    dismissSas,
    typedSas,
    sasDigitCount,
    sasSlotGuide,
    onSasInput,
    submitTypedSas,
    rejectPairing,
    pairingCapabilities,
    addPhoneSetupOpen,
    pairingBusy,
    pairingError,
    pairingGrantSummary,
    activePairing,
    pairingExpired,
    countdownSeconds,
    claimInFlight,
    qrDataUrl,
    startPairing,
    addPhone,
    connectFirstPhone,
    cancelPairing,
  };
}
