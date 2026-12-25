<template>
  <div class="mobile-tab">
    <RemoteAccessPauseControl v-if="showPauseControl" />
    <p v-if="paused" class="mobile-tab__intro" role="status">
      Mobile access is paused along with other remote connections. Your phones remain paired.
    </p>
    <div
      v-if="activeView === 'overview' && mobileAccessWarning"
      class="mobile-tab__access-warning"
      :class="{
        'mobile-tab__access-warning--expired': mobileAccessWarning === 'trial-expired',
        'mobile-tab__access-warning--expiring': mobileAccessWarning === 'trial-expiring',
      }"
      role="alert"
    >
      <strong>{{ mobileAccessWarningTitle }}</strong>
      <span v-if="mobileAccessWarning === 'trial-expired'">
        Mobile phone access is unavailable until account access is restored.
      </span>
      <span v-else-if="mobileAccessWarning === 'trial-expiring'">
        Your mobile trial ends soon. Review account access before it expires.
      </span>
      <span v-else>
        This desktop is not authorized to serve paired phones. Check account status and the phone connection below.
      </span>
      <button
        v-if="mobileAccessWarning === 'authorization-denied'"
        type="button"
        class="button button--ghost mobile-tab__card-action"
        @click="activeView = 'phones'"
      >
        Review phones
      </button>
      <button v-else type="button" class="button button--ghost mobile-tab__card-action" @click="activeView = 'account'">
        Review account
      </button>
    </div>
    <div class="mobile-tab__controls">
      <nav v-if="accountAvailable" class="mobile-tab__subtabs" role="tablist" aria-label="Mobile settings sections">
        <button
          v-for="tab in mobileTabs"
          :id="tabId(tab.id)"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="activeView === tab.id"
          :aria-controls="panelId(tab.id)"
          :tabindex="activeView === tab.id ? 0 : -1"
          class="mobile-tab__subtab"
          :class="{ 'mobile-tab__subtab--active': activeView === tab.id }"
          @keydown="onSubtabKeydown($event, tab.id)"
          @click="activeView = tab.id"
        >
          {{ tab.label }}
        </button>
      </nav>
      <section
        v-if="accountAvailable"
        :id="activeView === 'phones' ? undefined : panelId(activeView)"
        :role="activeView === 'phones' ? undefined : 'tabpanel'"
        :aria-labelledby="activeView === 'phones' ? undefined : tabId(activeView)"
        class="mobile-tab__section"
        :class="{ 'mobile-tab__section--auxiliary': activeView === 'phones' }"
      >
        <SettingsAccountTab
          :view="activeView === 'phones' ? 'hidden' : activeView"
          :visible="visible"
          :phone-count="activePhoneCount"
          @navigate-phones="activeView = 'phones'"
          @connect-first-phone="connectFirstPhone"
          @navigate-account="activeView = 'account'"
        />
      </section>

      <MobileStoreLink v-if="activeView === 'overview' && showStoreLink" />
      <MobileOverviewCards
        v-if="activeView === 'overview' && pairingReady"
        v-model:active-view="activeView"
        :paused="paused"
        :hosted-access-blocked="hostedAccessBlocked"
        :overview-connection-label="overviewConnectionLabel"
        :active-phones="activePhones"
        :active-phone-count="activePhoneCount"
        :relay-ready="relayReady"
        :mobile-relay-enabled="mobileRelayEnabled"
        :relay-label="relayLabel"
        :overview-relay-note="overviewRelayNote"
        :relay-traffic="relayTraffic"
        :relay-busy="relayBusy"
        :relay-error="relayError"
        :relay-status-error="relayStatusError"
        @set-relay-enabled="setRelayEnabled"
      />

      <div
        v-if="activeView === 'phones'"
        :id="panelId('phones')"
        role="tabpanel"
        :aria-labelledby="accountAvailable ? tabId('phones') : undefined"
        class="mobile-tab__phone-view"
      >
        <MobileStoreLink v-if="showStoreLink" />
        <template v-if="!activePairing && !pairingSas">
          <div class="mobile-tab__phone-header">
            <h3 id="mobile-tab-phone-pairing" class="mobile-tab__section-title">
              {{ mobileDevices.length ? "Your phones" : "Connect your first phone" }}
            </h3>
            <button
              v-if="mobileDevices.length > 0 && !addPhoneSetupOpen"
              type="button"
              class="button button--primary mobile-tab__add-phone"
              :disabled="paused || !canStartPairing || pairingBusy || enableBusy"
              :title="
                pairingUnavailableReason ||
                'Show a single-use pairing QR code right away. Scan it with strIDEterm Mobile\'s Pair device screen within 2 minutes.'
              "
              @click="addPhone"
            >
              <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path d="M10 4v12M4 10h12" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
              </svg>
              Add phone
            </button>
          </div>
          <p v-if="mobileDevices.length === 0" class="mobile-tab__intro">
            Pair strIDEterm Mobile to open your profiles and terminals, receive notifications, and respond from your
            phone.
          </p>
          <p v-else class="mobile-tab__intro">
            <strong>Add phone</strong> shows a single-use QR code straight away. Scan it in strIDEterm Mobile under
            <strong>Pair device</strong> and type the code the phone then shows. The new phone gets
            {{ pairingGrantSummary }}; change that per device afterwards with <em>Edit access</em>.
          </p>
          <p v-if="enableError && !mobileEnabled && mobileDevices.length > 0" class="mobile-tab__error" role="alert">
            {{ enableError }}
          </p>
          <p
            v-if="pairingUnavailableReason && installationRegistered && !paused"
            class="mobile-tab__intro mobile-tab__intro--note"
            role="status"
          >
            {{ pairingUnavailableReason }}
            <button type="button" class="mobile-tab__inline-action" @click="activeView = 'account'">
              Go to Account
            </button>
          </p>
          <div v-if="enableBusy || pairingBusy" class="pairing-progress" role="status" aria-live="polite">
            <span class="pairing-progress__spinner" aria-hidden="true"></span>
            <div>
              <strong>{{ pairingBusy ? "Generating pairing QR code…" : "Preparing phone pairing…" }}</strong>
              <p>
                {{
                  pairingBusy
                    ? "Creating a secure, single-use invitation. Keep this window open."
                    : "Connecting this desktop to your account. The QR code comes next."
                }}
              </p>
            </div>
          </div>
          <ol v-if="mobileDevices.length === 0" class="mobile-tab__steps" aria-label="Pairing progress">
            <li :class="{ 'mobile-tab__step--active': !mobileEnabled }">
              <strong>Prepare</strong><span>Turn on phone pairing.</span>
            </li>
            <li :class="{ 'mobile-tab__step--active': mobileEnabled }">
              <strong>Scan</strong><span>In strIDEterm Mobile, open Pair device.</span>
            </li>
            <li><strong>Confirm</strong><span>Compare the code on both screens.</span></li>
          </ol>
        </template>

        <!-- THE ONE STEP THAT IS ACTUALLY AVAILABLE, and nothing else. A phone pairs to an installation,
         so there is nothing to pair to until this computer is registered — and every control below
         would fail for a reason that is not where the person is looking. -->
        <p v-if="accountAvailable && !installationRegistered" class="mobile-tab__intro mobile-tab__intro--note">
          Register this computer first.
          <button type="button" class="mobile-tab__inline-action" @click="activeView = 'account'">Go to Account</button>
        </p>
        <!-- `pairingReady` rather than `installationRegistered` so a build with NO account surface at all
         (the remote web client already loses the whole section; a build with no control plane keeps
         it) behaves as it always did, instead of being told to go and register somewhere that does
         not exist. -->
        <template v-if="pairingReady">
          <!-- BEFORE THE FIRST PHONE, THE STEP — NOT THE SETTING. The checkbox's real job is the ongoing
           one its own tooltip describes: silence a paired phone without unpairing it. As the gate in
           front of a first pairing it was a second, unexplained question asked of somebody who had
           just registered this computer and started a trial FOR these features, and who then found
           an unticked box and no stated reason. So until there is something to silence, the page
           offers the thing they came to do; the switch itself lives in Advanced at the bottom, since
           by the time it has a job the answer to "do I want this?" is already yes. -->
          <fieldset class="mobile-tab__mutation-group" :disabled="paused">
            <template v-if="!mobileEnabled && mobileDevices.length === 0">
              <button type="button" class="button" :disabled="enableBusy || secureStorageMissing" @click="enableMobile">
                <span v-if="enableBusy" class="mobile-tab__spinner" aria-hidden="true"></span>
                Turn on phone pairing
              </button>
              <p class="mobile-tab__intro mobile-tab__intro--muted">
                This opens the connection to the account service so a phone can be paired and receive pushes. You can
                turn it off again at any time, without unpairing anything.
              </p>
              <p v-if="secureStorageMissing" class="mobile-tab__error" role="alert">
                {{ SECURE_STORAGE_REQUIRED_COPY }}
              </p>
              <p v-if="enableError" class="mobile-tab__error">{{ enableError }}</p>
            </template>
          </fieldset>
        </template>

        <div v-if="paused && mobileDevices.some((device) => !device.revoked)" class="mobile-tab__resume-card">
          <strong>Phone access is paused</strong>
          <span>Your pairings and access settings are preserved.</span>
          <RemoteAccessPauseControl />
        </div>

        <template v-if="pairingReady && (mobileEnabled || mobileDevices.length > 0)">
          <!--
        The pairing SAS, and the decision that turns it into an authorization (review 3 §P0.1).

        Both ends derive this from the same transcript — both public keys, both device ids, the
        pair and the invitation — and neither takes it from the backend (review 2 §P0.4). The phone
        shows the code; a control plane that substituted a key produces two codes that differ, which
        is the one part of the pinning story a person rather than a rule enforces.

        THE DESKTOP DOES NOT SHOW THE CODE (review 3 §3.6). It used to, beside a "Codes match"
        button, and an attacker who scanned the invitation first left the user's own phone with
        "already used" and this screen with a code and a button: comparing became a click. The user
        now TYPES what the phone shows, the backend compares it with its own derivation and refuses
        a mismatch, and this component never holds the expected value at all — only whether one
        exists. The label is whatever the claiming device called itself, so it is rendered as plain
        quoted text and never as emphasis.

        WHAT CHANGED. This block used to have one button, "I compared them", which hid the code and did
        nothing else: the device was already live by the time it appeared, and the remedy for a mismatch
        was the prose "revoke the device below and pair again" — i.e. after the fact. The two buttons
        below are the actual gate. Until the right code is typed and "Activate" pressed, the device receives no event, executes
        no command and gets no WebView session; "Mismatch" revokes it outright; and closing this dialog
        without choosing leaves it inert until the server's pending-approval TTL sweeps it.
      -->
          <MobilePairingSection
            v-if="mobileEnabled && (pairingSas || activePairing || mobileDevices.length === 0 || addPhoneSetupOpen)"
            ref="pairingSection"
            v-model:pairing-capabilities="pairingCapabilities"
            v-model:add-phone-setup-open="addPhoneSetupOpen"
            :paused="paused"
            :pairing-sas="pairingSas"
            :typed-sas="typedSas"
            :sas-digit-count="sasDigitCount"
            :sas-slot-guide="sasSlotGuide"
            :approval-busy="approvalBusy"
            :approval-error="approvalError"
            :has-active-pairing="!!activePairing"
            :pairing-expired="pairingExpired"
            :pairing-grant-summary="pairingGrantSummary"
            :can-start-pairing="canStartPairing"
            :pairing-busy="pairingBusy"
            :pairing-unavailable-reason="pairingUnavailableReason"
            :pairing-error="pairingError"
            :mobile-device-count="mobileDevices.length"
            :qr-data-url="qrDataUrl"
            :claim-in-flight="claimInFlight"
            :countdown-seconds="countdownSeconds"
            @sas-input="onSasInput"
            @submit-sas="submitTypedSas"
            @reject="rejectPairing"
            @dismiss-sas="dismissSas"
            @start-pairing="startPairing"
            @cancel-pairing="cancelPairing"
          />

          <!-- Devices -->
          <!--
        THE CAPS LIVE ON THE ACCOUNT PAGE, and this points at them rather than repeating them
        (plan §8.3). What is listed below is what THIS desktop has paired; how many phones and
        desktops the ACCOUNT is allowed, and which of them are enrolled, is one account-wide fact and
        must have one place that states it. Two pages each computing "how many are left" is how they
        end up disagreeing on the screen where somebody is trying to work out why they cannot add
        another one.
      -->
          <p v-if="accountUsageAvailable && !activePairing && !pairingSas" class="mobile-tab__account-link">
            Phones on this account: <strong>{{ accountPhoneUsage }}</strong>.
            <button type="button" class="mobile-tab__inline-action" @click="activeView = 'account'">
              View account limits
            </button>
          </p>
          <MobileDeviceList
            v-if="!activePairing && !pairingSas"
            :profiles="profileOptions"
            :refresh-on-mount="false"
            :highlight-device-id="justPairedDeviceId"
          />
          <details v-if="!activePairing && !pairingSas" class="mobile-tab__privacy">
            <summary>Privacy and retention</summary>
            <p class="mobile-tab__privacy-copy">
              Pairing invitations expire after 2 minutes. Push events are retained up to 7 days and audit metadata up to
              30 days.
            </p>
          </details>
        </template>

        <MobileDeviceList
          v-if="!pairingReady && mobileDevices.length > 0 && !activePairing && !pairingSas"
          :profiles="profileOptions"
          :refresh-on-mount="false"
        />

        <!--
      ADVANCED, AND LAST. Everything in here is a switch whose answer is already yes by the time
      anyone is on this page: the person came to pair a phone, so "Enable Mobile" is not a question
      to put in front of the thing they came to do. These controls let them change their mind later,
      plus the status lines that belong with them. Collapsed by default and
      below the device list, so the page reads as pair → devices → and, if you need it, the plumbing.

      NOT gated on `mobileEnabled`: with Mobile off but a phone still paired, this is the only place
      that can turn it back on. `<details>` keeps its content in the DOM while closed, so nothing
      here becomes unreachable to a keyboard or to find-in-page.
    -->
        <MobileAdvancedSettings
          v-if="pairingReady && !activePairing && !pairingSas && (mobileEnabled || mobileDevices.length > 0)"
          :paused="paused"
          :mobile-enabled="mobileEnabled"
          :enable-busy="enableBusy"
          :enable-error="enableError"
          :secure-storage-missing="secureStorageMissing"
          :secure-storage-required-copy="SECURE_STORAGE_REQUIRED_COPY"
          :health-badge-class="healthBadgeClass"
          :health-title="healthTitle"
          :health-label="healthLabel"
          :health-busy="healthBusy"
          :mobile-connection-health="mobileConnectionHealth"
          :mobile-quota="mobileQuota"
          :quota-title="quotaTitle"
          :quota-percent="quotaPercent"
          :mobile-relay-enabled="mobileRelayEnabled"
          :mobile-relay-status="mobileRelayStatus"
          :mobile-relay-require-e2e="mobileRelayRequireE2e"
          :relay-busy="relayBusy"
          :relay-status-busy="relayStatusBusy"
          :relay-error="relayError"
          :relay-badge-class="relayBadgeClass"
          :relay-title="relayTitle"
          :relay-label="relayLabel"
          :relay-network-error-text="relayNetworkErrorText"
          :require-e2e-busy="requireE2eBusy"
          :require-e2e-error="requireE2eError"
          @toggle-enabled="onToggleEnabled"
          @refresh-health="refreshHealth"
          @toggle-relay-enabled="onToggleRelayEnabled"
          @toggle-require-e2e="onToggleRequireE2e"
          @refresh-relay-status="refreshRelayStatus"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onBeforeUnmount, useId, watch } from "vue";
import { useAppStore } from "../../../stores/app.js";
import MobileDeviceList from "../../mobile/MobileDeviceList.vue";
import MobileStoreLink from "../../mobile/MobileStoreLink.vue";
import { useAccountStore } from "../../../stores/account.js";
import RemoteAccessPauseControl from "../../layout/RemoteAccessPauseControl.vue";
import SettingsAccountTab from "./SettingsAccountTab.vue";
import { getMobileAccessWarning } from "../../../lib/mobile-access-warning.js";
import { describeNetworkErrorCode } from "../../../lib/network-error-copy.js";
import { mobileErrorCopy, mobileResultReasonCopy } from "./mobile-error-copy.js";
import MobileAdvancedSettings from "./MobileAdvancedSettings.vue";
import MobileOverviewCards from "./MobileOverviewCards.vue";
import MobilePairingSection from "./MobilePairingSection.vue";
import { CAPABILITY_OPTIONS, useMobilePairing, type MobileCapability, type ProfileOption } from "./useMobilePairing.js";

type MobileView = "overview" | "phones" | "account";

interface Props {
  showPauseControl?: boolean;
  visible?: boolean;
  profiles?: ProfileOption[];
  initialView?: MobileView;
}

const props = withDefaults(defineProps<Props>(), {
  profiles: () => [],
  showPauseControl: true,
  visible: true,
  initialView: "overview",
});

const mobileTabs: Array<{ id: MobileView; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "phones", label: "Phones" },
  { id: "account", label: "Account" },
];
const activeView = ref<MobileView>(props.initialView);
const tabsId = useId();
const tabId = (view: MobileView) => `${tabsId}-${view}-tab`;
const panelId = (view: MobileView) => `${tabsId}-${view}-panel`;

const appStore = useAppStore();
const accountStore = useAccountStore();
const paused = computed(() => appStore.payload?.appState?.settings?.remoteAccess?.paused === true);

// Mobile's keys are only ever stored encrypted, so without the OS keychain the desktop refuses to turn
// Mobile on (and will not start it if an earlier run left it on). Shown as a reason, not left to a
// failed click: the refusal itself reaches this panel only as a generic "could not update".
const SECURE_STORAGE_REQUIRED_COPY =
  "Phone pairing needs secure storage, and this computer has none available (on Linux, install libsecret / gnome-keyring). Mobile's keys are never stored as plain text.";
const secureStorageMissing = computed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  () => (appStore.payload as any)?.secureStorage?.available === false,
);

// What "profiles" on a device row promises. The profile is an application boundary: it keeps a phone out of
// other profiles' workspaces, terminals and files in the app. It is not an operating-system boundary —
// a terminal is a shell on this computer under your account.
const profileAccessTitle =
  "This phone can use every profile except the ones listed, and new profiles are included automatically. Inside a profile it has that profile's terminals — a shell on this computer under your account — and files, so excluding a profile keeps the phone out of it in the app, not at the operating-system level.";
/** Whether this transport has the account surface at all — desktop-only, so absent on the web client. */
const accountAvailable = computed(() => accountStore.available);
/**
 * Whether this computer is registered against an account.
 *
 * PAIRING CANNOT PRECEDE IT, and until now the page let somebody try. A phone pairs to an
 * INSTALLATION, and the invitation, the relay grant and the device row are all written against the
 * account this machine is enrolled in — so with no registration there is nothing for a phone to pair
 * to. Worse, enrolment itself needs the installation session that turning Mobile on happens to
 * create, so the old order let a person switch Mobile on, scan a QR and get a failure whose real
 * cause was three steps earlier. Showing the pairing controls only once the machine is registered
 * makes the sequence the page's shape rather than something the user has to know.
 *
 * On a build with no hosted control plane there is no account surface at all, and `accountAvailable`
 * already hides the whole section.
 */
const installationRegistered = computed(() => accountStore.state.installationRegistered === true);
/**
 * Whether the pairing controls are worth showing at all.
 *
 * Two ways to be ready, and the second is not a loophole: where there is no account surface there is
 * no registration to wait for, and hiding pairing behind one would make a control-plane-less build
 * unusable while pointing at a section it does not render.
 */
const pairingReady = computed(() => !accountAvailable.value || installationRegistered.value);
/** Absent on the remote web client and in a build with no hosted control plane. */
const accountUsageAvailable = computed(() => accountStore.overview !== null);
const accountPhoneUsage = computed(() => {
  const usage = accountStore.overview?.usage.mobileDevices;
  return usage ? `${usage.used} / ${usage.limit}` : "";
});
const hostedAccessBlocked = computed(() => {
  const state = accountStore.entitlement?.state;
  return state === "unbound" || state === "lapsed" || state === "revoked" || state === "billing_unconfigured";
});
const pairingUnavailableReason = computed(() => {
  if (accountStore.onlineBootstrap.phase === "failed") {
    return "Online services configuration could not be verified. Phone pairing is unavailable until it is restored.";
  }
  if (paused.value) return "Remote access is paused. Resume it before pairing a phone.";
  if (!accountAvailable.value) return "";
  if (!installationRegistered.value) return "Register this computer first.";
  if (hostedAccessBlocked.value)
    return "Mobile access is unavailable for this account. Review account access to continue.";
  return "";
});
const canStartPairing = computed(() => pairingUnavailableReason.value === "");
const showStoreLink = computed(() => accountAvailable.value && mobileDevices.value.length === 0);
const mobileEnabled = computed(() => appStore.mobileEnabled);
const mobileDevices = computed(() => appStore.mobileDevices);
const activePhones = computed(() =>
  mobileDevices.value.filter((device) => !device.revoked && device.state === "active"),
);
const activePhoneCount = computed(() => activePhones.value.length);
const mobileConnectionHealth = computed(() => appStore.mobileConnectionHealth);
const mobileEntitlement = computed(() => accountStore.entitlement ?? accountStore.overview?.entitlement);
const mobileAccessWarning = computed(() =>
  getMobileAccessWarning({
    mobileEnabled: mobileEnabled.value,
    pairedPhoneCount: activePhoneCount.value,
    health: mobileConnectionHealth.value,
    entitlement: mobileEntitlement.value,
    now: nowTick.value,
  }),
);
const mobileAccessWarningTitle = computed(() => {
  if (mobileAccessWarning.value === "authorization-denied") return "Mobile access needs attention";
  const notAfter = mobileEntitlement.value?.notAfter;
  if (typeof notAfter !== "number" || !Number.isFinite(notAfter) || notAfter <= 0) {
    return mobileAccessWarning.value === "trial-expired" ? "Free trial ended" : "Free trial ends soon";
  }
  const date = new Date(notAfter);
  const dateOptions: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  if (date.getFullYear() !== new Date(nowTick.value).getFullYear()) dateOptions.year = "numeric";
  const label = mobileAccessWarning.value === "trial-expired" ? "Free trial ended" : "Free trial ends";
  return `${label} ${new Intl.DateTimeFormat("en", dateOptions).format(date)}`;
});
const mobileQuota = computed(() => appStore.mobileQuota);
const pairingSas = computed(() => appStore.mobilePairingSas);
const overviewConnectionLabel = computed(() => {
  if (paused.value) return "Paused";
  if (!mobileEnabled.value) return "Off";
  return healthLabel.value;
});

watch(
  accountAvailable,
  (available) => {
    if (!available && activeView.value !== "phones") activeView.value = "phones";
  },
  { immediate: true },
);

function onSubtabKeydown(event: KeyboardEvent, tab: MobileView): void {
  const index = mobileTabs.findIndex((item) => item.id === tab);
  if (index < 0) return;
  const next =
    event.key === "ArrowRight" || event.key === "ArrowDown"
      ? index + 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp"
        ? index - 1
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? mobileTabs.length - 1
            : null;
  if (next === null) return;
  event.preventDefault();
  activeView.value = mobileTabs[(next + mobileTabs.length) % mobileTabs.length]!.id;
  (event.currentTarget as HTMLElement).parentElement
    ?.querySelectorAll<HTMLButtonElement>("button")
    [(next + mobileTabs.length) % mobileTabs.length]?.focus();
}

/** The badge text for a device that is not yet active — says which step it is waiting on. */
function pendingStateLabel(state: string): string {
  switch (state) {
    case "claimed":
      return "proving key";
    case "keyProven":
      return "awaiting your confirmation";
    case "userApproved":
      return "activating";
    default:
      return state;
  }
}

function pendingStateHint(state: string): string {
  switch (state) {
    case "claimed":
      return "Claimed, but this desktop has not yet verified that it holds the key it published. It can do nothing.";
    case "keyProven":
      return "It holds the right key. Compare the pairing code above and confirm — until you do, it receives no notifications and can run no commands.";
    case "userApproved":
      return "You confirmed the code; waiting for the server to activate it. It is not usable yet.";
    default:
      return "This device is not active and can do nothing.";
  }
}

function profileLabel(profileId: string): string {
  return profileOptions.value.find((p) => p.id === profileId)?.name || profileId;
}
function capabilityLabel(capability: string): string {
  return CAPABILITY_OPTIONS.find((option) => option.id === capability)?.label || capability;
}
function formatTimestamp(ts: number): string {
  if (!ts) return "never";
  return new Date(ts).toLocaleString();
}
// --- Enable/disable ---
const enableBusy = ref(false);
const enableError = ref("");
async function setEnabled(checked: boolean): Promise<boolean> {
  enableBusy.value = true;
  enableError.value = "";
  try {
    await appStore.setMobileEnabled(checked);
    return true;
  } catch (err) {
    enableError.value = mobileErrorCopy(err, "enable");
    return false;
  } finally {
    enableBusy.value = false;
  }
}

async function onToggleEnabled(event: Event) {
  await setEnabled((event.target as HTMLInputElement).checked);
}

/** The first-run button. Same call as ticking the box — a different sentence, not a different act. */
async function enableMobile() {
  await setEnabled(true);
}

/** When [deviceId] started the live session it holds right now, or null when it holds none. */
function connectedSince(deviceId: string): number | null {
  return appStore.mobileConnectedDevices.find((device) => device.deviceId === deviceId)?.startedAt ?? null;
}

// --- Managed relay ---
const mobileRelayEnabled = computed(() => appStore.mobileRelayEnabled);
const mobileRelayStatus = computed(() => appStore.mobileRelayStatus);
const relayBusy = ref(false);
const relayStatusBusy = ref(false);
const relayError = ref("");
const relayStatusError = ref("");
const relayReady = computed(
  () => !paused.value && mobileRelayEnabled.value && mobileRelayStatus.value?.state === "ready",
);

function formatRelayBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? "KiB" : bytes < 1024 ** 3 ? "MiB" : "GiB";
  const divisor = unit === "KiB" ? 1024 : unit === "MiB" ? 1024 ** 2 : 1024 ** 3;
  return `${(bytes / divisor).toFixed(1)} ${unit}`;
}

const relayTraffic = computed(() => {
  const stats = mobileRelayStatus.value?.stats;
  if (
    !stats ||
    !Number.isFinite(stats.bytesIn) ||
    !Number.isFinite(stats.bytesOut) ||
    stats.bytesIn < 0 ||
    stats.bytesOut < 0
  )
    return null;
  return { received: formatRelayBytes(stats.bytesIn), sent: formatRelayBytes(stats.bytesOut) };
});

async function onToggleRelayEnabled(event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  await setRelayEnabled(checked);
}

async function setRelayEnabled(enabled: boolean) {
  relayBusy.value = true;
  relayError.value = "";
  try {
    await appStore.setMobileRelayEnabled(enabled);
  } catch (err) {
    relayError.value = mobileErrorCopy(err, "relay");
  } finally {
    relayBusy.value = false;
  }
}

// --- Require end-to-end encryption over the relay ---
const mobileRelayRequireE2e = computed(() => appStore.mobileRelayRequireE2e);
const requireE2eBusy = ref(false);
const requireE2eError = ref("");

async function onToggleRequireE2e(event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  requireE2eBusy.value = true;
  requireE2eError.value = "";
  try {
    await appStore.setMobileRelayRequireE2e(checked);
  } catch (err) {
    requireE2eError.value = mobileErrorCopy(err, "relay");
    // The box shows the store's value, which did not change; put the native checkbox back with it.
    (event.target as HTMLInputElement).checked = mobileRelayRequireE2e.value;
  } finally {
    requireE2eBusy.value = false;
  }
}

async function refreshRelayStatus() {
  if (relayStatusBusy.value) return;
  relayStatusBusy.value = true;
  try {
    await appStore.refreshMobileRelayStatus();
    relayStatusError.value = "";
  } catch {
    relayStatusError.value = "Could not refresh relay status.";
  } finally {
    relayStatusBusy.value = false;
  }
}

/**
 * The relay's own state, in the same badge vocabulary the Firebase health row uses.
 *
 * The states are the connector's (`electron/backend/mobile/mobile-relay-connector.ts`), plus `off`
 * for "no connector exists". `ready` is the only one that means a phone can actually open a session,
 * which is why it is the only one shown as connected — an "on" switch over a connector that never
 * finished authenticating is exactly the thing this row exists to distinguish.
 */
const relayLabel = computed(() => {
  const state = String(mobileRelayStatus.value?.state ?? "");
  switch (state) {
    case "":
      return "Not checked yet";
    case "off":
      return "Off";
    case "ready":
      return "Connected";
    case "connecting":
    case "authenticating":
    case "syncing":
      return "Connecting…";
    case "draining":
      return "Finishing sessions…";
    case "idle":
    case "closed":
      return mobileRelayStatus.value?.lastError ? "Not connected" : "Starting…";
    default:
      return state;
  }
});

const overviewRelayNote = computed(() => {
  if (paused.value) return "Remote connections are paused. Your phones remain paired.";
  if (mobileRelayEnabled.value) {
    return mobileRelayStatus.value?.state === "ready"
      ? "Connected and ready for paired phones."
      : `Relay is enabled; status: ${relayLabel.value}.`;
  }
  return "Relay sessions are disconnected. Your phones remain paired.";
});

// A classified transport failure (TLS inspection above all) is explained in words; any other
// relay error stays in the badge's title, as before.
const relayNetworkErrorText = computed(() => describeNetworkErrorCode(mobileRelayStatus.value?.lastError));

const relayBadgeClass = computed(() => {
  const state = String(mobileRelayStatus.value?.state ?? "");
  if (state === "ready") return "badge--ok";
  if (state === "off" || state === "") return "badge--off";
  return "badge--warn";
});

const relayTitle = computed(() => {
  const status = mobileRelayStatus.value;
  if (!status) return "The relay has not been asked for its state yet.";
  const parts = [`state: ${status.state ?? "unknown"}`];
  if (status.relayOrigin) parts.push(`relay: ${status.relayOrigin}`);
  // A fixed code, never an exception's text — see MobileRelayManager.status().
  if (status.lastError) parts.push(`last error: ${status.lastError}`);
  return parts.join(" · ");
});

// --- Connection health ---
const healthBusy = ref(false);
async function refreshHealth() {
  healthBusy.value = true;
  try {
    await appStore.refreshMobileConnectionHealth();
  } finally {
    healthBusy.value = false;
  }
}
// A connected transport whose writes are all refused used to read as "Connected" — see
// MobileConnectionHealth.pairAuthorization. Authorization is checked BEFORE the connection state is
// reported as good, because it is the more specific fact: the link is up and useless.
const healthLabel = computed(() => {
  const h = mobileConnectionHealth.value;
  if (!h) return "Unknown";
  if (!h.running) return "Stopped";
  if (h.connectionState !== "connected") return "Disconnected";
  return h.pairAuthorization === "denied" ? "Not authorized" : "Connected";
});
const healthBadgeClass = computed(() => {
  const h = mobileConnectionHealth.value;
  if (!h || !h.running) return "badge--off";
  if (h.pairAuthorization === "denied") return "badge--warn";
  return h.connectionState === "connected" ? "badge--ok" : "badge--warn";
});
const healthTitle = computed(() => {
  const h = mobileConnectionHealth.value;
  if (!h) return "Connection health has not been checked yet — click Refresh.";
  if (h.pairAuthorization === "denied") {
    return (
      "The cloud no longer recognises this desktop as the owner of its pair, so every request from " +
      "a paired phone is refused and the phone shows this desktop as unreachable. Re-pair the phone " +
      "to fix it."
    );
  }
  return `${h.deviceCount} active device(s). ${h.pendingInvitation ? "A pairing invitation is currently pending." : ""}`;
});

// --- Quota ---
const quotaPercent = computed(() => {
  const q = mobileQuota.value;
  if (!q || !q.limit) return 0;
  return Math.min(100, Math.round((q.used / q.limit) * 100));
});
const quotaTitle = computed(
  () =>
    "Approximate local count of pushes sent today (desktop-side; the authoritative server-enforced limit lives in the cloud). Resets at the next UTC midnight.",
);

// --- Pairing ---
const pairingSection = ref<InstanceType<typeof MobilePairingSection> | null>(null);
const sasBlock = computed(() => pairingSection.value?.sasBlock ?? null);
const pairingQr = computed(() => pairingSection.value?.pairingQr ?? null);
const nowTick = ref(Date.now());
const {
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
} = useMobilePairing({
  appStore,
  props,
  activeView,
  nowTick,
  paused,
  pairingSas,
  pairingReady,
  canStartPairing,
  mobileEnabled,
  setEnabled,
  enableError,
  sasBlock,
  pairingQr,
});
let tickTimer: ReturnType<typeof setInterval> | null = null;
let relayOverviewTimer: ReturnType<typeof setInterval> | null = null;

const reviewError = reactive(new Map<string, string>());
async function reviewPendingPairing(deviceId: string) {
  reviewError.delete(deviceId);
  try {
    await appStore.refreshMobileDevicesAwaitingApproval(deviceId);
    if (appStore.mobilePairingSas?.deviceId !== deviceId) {
      reviewError.set(deviceId, "The pairing code for this phone is no longer available. Start pairing again.");
    }
  } catch (error) {
    reviewError.set(deviceId, mobileErrorCopy(error, "review"));
  }
}

// --- Rename ---
const renamingDeviceId = ref<string | null>(null);
const renameDraft = ref("");
function startRename(device: { deviceId: string; label: string }) {
  renamingDeviceId.value = device.deviceId;
  renameDraft.value = device.label;
}
async function confirmRename(device: { deviceId: string }) {
  const label = renameDraft.value.trim();
  if (!label) return;
  await appStore.renameMobileDevice(device.deviceId, label);
  renamingDeviceId.value = null;
}

// --- Allowlist edit ---
const editingAllowlistId = ref<string | null>(null);
const accessSaving = ref(false);
const accessError = ref("");
const allowlistDraft = reactive<{ capabilities: MobileCapability[]; excludedProfileIds: string[] }>({
  capabilities: [],
  excludedProfileIds: [],
});
function toggleAllowlistEdit(device: {
  deviceId: string;
  capabilities: MobileCapability[];
  profileAllowlist: string[];
  excludedProfileIds?: string[];
}) {
  if (editingAllowlistId.value === device.deviceId) {
    editingAllowlistId.value = null;
    return;
  }
  accessError.value = "";
  allowlistDraft.capabilities = [...device.capabilities];
  allowlistDraft.excludedProfileIds = [...(device.excludedProfileIds || [])];
  editingAllowlistId.value = device.deviceId;
}
async function saveAllowlist(device: { deviceId: string }) {
  if (accessSaving.value) return;
  accessSaving.value = true;
  accessError.value = "";
  try {
    await appStore.updateMobileDeviceAllowlist(device.deviceId, {
      capabilities: [...allowlistDraft.capabilities],
      excludedProfileIds: [...allowlistDraft.excludedProfileIds],
    });
    if (editingAllowlistId.value === device.deviceId) editingAllowlistId.value = null;
  } catch {
    accessError.value = "Could not synchronize access with the phone. Please try again.";
  } finally {
    accessSaving.value = false;
  }
}

const remoteUiBusyId = ref<string | null>(null);
const remoteUiError = reactive<Record<string, string>>({});
async function toggleRemoteUiPause(device: { deviceId: string; remoteUiPaused: boolean }) {
  remoteUiBusyId.value = device.deviceId;
  delete remoteUiError[device.deviceId];
  try {
    await appStore.setMobileDeviceRemoteUiPaused(device.deviceId, !device.remoteUiPaused);
  } catch (error) {
    remoteUiError[device.deviceId] = mobileErrorCopy(error, "relay");
  } finally {
    remoteUiBusyId.value = null;
  }
}

// --- Revoke ---
async function confirmRevoke(device: { deviceId: string; label: string }) {
  const confirmed = await appStore.confirmInApp({
    title: "Revoke mobile device?",
    message: `"${device.label}" will immediately lose push notifications and remote access. This cannot be undone — the phone must be re-paired.`,
    confirmLabel: "Revoke",
    danger: true,
  });
  if (!confirmed) return;
  try {
    await appStore.revokeMobileDevice(device.deviceId);
    delete revokeError[device.deviceId];
  } catch (error) {
    revokeError[device.deviceId] = mobileErrorCopy(error, "revoke");
  }
}

const revokeError = reactive<Record<string, string>>({});

// --- Forget (clear a revoked row) ---
//
// NO CONFIRMATION DIALOG, unlike Revoke, and that asymmetry is the point: revoking cuts a phone off
// and cannot be undone, while this removes a line from a list and costs nothing anyone can miss —
// the phone stays revoked, and the audit log keeps the pairing's history either way. A confirmation
// on a harmless action is how people learn to click through the one that is not.
const forgetBusyId = ref<string | null>(null);
const forgetError = reactive<Record<string, string>>({});
async function forgetDevice(device: { deviceId: string }) {
  forgetBusyId.value = device.deviceId;
  delete forgetError[device.deviceId];
  try {
    const result = await appStore.forgetMobileDevice(device.deviceId);
    // The backend refuses an active device and one whose cloud revocation is still owed. Neither is
    // reachable from this button today, so if one arrives it is a real answer and is shown as one.
    if (!result.ok) {
      forgetError[device.deviceId] = mobileResultReasonCopy(result.reason, "forget");
    }
  } catch (err) {
    forgetError[device.deviceId] = mobileErrorCopy(err, "forget");
  } finally {
    forgetBusyId.value = null;
  }
}

// --- Test push ---
const testPushBusyId = ref<string | null>(null);
const testPushResult = reactive<Record<string, string>>({});
async function sendTestPush(device: { deviceId: string }) {
  testPushBusyId.value = device.deviceId;
  try {
    const result = await appStore.sendMobileTestPush(device.deviceId);
    testPushResult[device.deviceId] = result?.ok
      ? "Test push sent."
      : mobileResultReasonCopy(result?.reason, "test-push");
  } catch (err) {
    testPushResult[device.deviceId] = mobileErrorCopy(err, "test-push");
  } finally {
    testPushBusyId.value = null;
  }
}

onMounted(() => {
  void appStore.refreshMobileDevices();
  void appStore.refreshMobileConnectionHealth();
  // The relay's state is runtime-only, so it is read rather than derived from the payload.
  void refreshRelayStatus();
  // Re-present a pairing code that was waiting for a decision when this desktop was last closed
  // (review 3 §P0.1's restart case). The code is derived from the transcript rather than stored, so
  // this asks the backend to recompute it; without it, a device claimed just before a restart would sit
  // in `keyProven` with no way for the user to either finish or reject it.
  void appStore.refreshMobileDevicesAwaitingApproval();
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 1000);
  relayOverviewTimer = setInterval(() => {
    if (props.visible && activeView.value === "overview" && mobileRelayEnabled.value && !paused.value)
      void refreshRelayStatus();
  }, 10000);
});
watch(
  () => [activeView.value, props.visible] as const,
  ([view, visible]) => {
    if (view === "overview" && visible) {
      void appStore.refreshMobileDevices();
      if (mobileRelayEnabled.value) void refreshRelayStatus();
    }
  },
);
onBeforeUnmount(() => {
  if (tickTimer) clearInterval(tickTimer);
  if (relayOverviewTimer) clearInterval(relayOverviewTimer);
});
</script>

<style scoped src="./mobile-connection-panel.css"></style>

<style scoped>
.mobile-tab__controls {
  display: grid;
  gap: 14px;
  min-width: 0;
  padding: 0;
  margin: 0;
  border: 0;
}

.mobile-tab__phone-view {
  display: grid;
  gap: 12px;
}

.mobile-tab {
  display: grid;
  gap: 14px;
  width: min(100%, 760px);
  margin: 0 auto;
}

.mobile-tab__subtabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--border, #333);
  border-radius: 8px;
  background: rgba(var(--tint), 0.025);
}

.mobile-tab__subtab {
  min-height: 36px;
  border: 1px solid transparent;
  border-radius: 6px;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}

.mobile-tab__subtab--active {
  color: var(--text, var(--fg, #222));
  border-color: color-mix(in srgb, var(--accent, #f2a63b) 60%, transparent);
  background: color-mix(in srgb, var(--accent, #f2a63b) 12%, transparent);
}

/* The two halves of this tab. A rule rather than a blank line, because the account half is a whole
   page's worth of controls and the pairing half below it is a different subject. */
.mobile-tab__section {
  display: grid;
  gap: 14px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border, #333);
}

.mobile-tab__section--auxiliary {
  padding-bottom: 0;
  border-bottom: 0;
}

.mobile-tab__section--auxiliary:has(.account-tab:empty) {
  display: none;
}

.mobile-tab__inline-action {
  padding: 0;
  border: 0;
  color: var(--accent);
  background: transparent;
  cursor: pointer;
  font: inherit;
  text-decoration: underline;
}

.mobile-tab__section-title {
  margin: 0;
  font-size: 13px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}

.mobile-tab__phone-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.mobile-tab__add-phone {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.mobile-tab__add-phone svg {
  width: 14px;
  height: 14px;
}

.mobile-tab__access-warning {
  display: grid;
  gap: 6px;
  padding: 12px;
  border: 1px solid color-mix(in srgb, #fbbf24 45%, var(--border, #333));
  border-radius: 8px;
  background: color-mix(in srgb, #fbbf24 8%, transparent);
  color: var(--text);
  font-size: 12px;
}

.mobile-tab__access-warning strong {
  color: #fbbf24;
}

.mobile-tab__access-warning--expired {
  border-color: color-mix(in srgb, var(--danger) 55%, var(--border, #333));
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}

.mobile-tab__access-warning--expired strong {
  color: var(--danger);
}

.mobile-tab__intro--note {
  padding: 8px 10px;
  background: rgba(var(--tint), 0.04);
  border-left: 3px solid var(--accent);
  border-radius: 4px;
}

.mobile-tab__intro--muted {
  opacity: 0.75;
}

.mobile-tab__steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
  counter-reset: mobile-step;
}

.mobile-tab__steps li {
  display: grid;
  gap: 3px;
  padding: 10px;
  border: 1px solid var(--border, #333);
  border-radius: 7px;
  counter-increment: mobile-step;
}

.mobile-tab__steps li::before {
  content: counter(mobile-step);
  color: var(--accent, #f2a63b);
  font-size: 11px;
  font-weight: 700;
}

.mobile-tab__steps .mobile-tab__step--active {
  border-color: color-mix(in srgb, var(--accent, #f2a63b) 70%, var(--border, #333));
  background: color-mix(in srgb, var(--accent, #f2a63b) 8%, transparent);
}

.mobile-tab__steps strong {
  font-size: 12px;
}

.mobile-tab__steps span {
  color: var(--muted);
  font-size: 11px;
  line-height: 1.35;
}

@media (max-width: 560px) {
  .mobile-tab__steps {
    grid-template-columns: 1fr;
  }
}

.mobile-tab__empty {
  color: var(--muted);
  font-size: 13px;
  margin: 0;
}

.mobile-tab__privacy {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
  margin: 0;
}

.mobile-tab__privacy-copy {
  margin: 4px 0 0 19px;
}

.mobile-tab__resume-card {
  display: grid;
  justify-items: start;
  gap: 6px;
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--accent, #f2a63b) 55%, var(--border, #333));
  border-radius: 7px;
  background: color-mix(in srgb, var(--accent, #f2a63b) 8%, transparent);
  font-size: 12px;
}

.mobile-tab__resume-card > span {
  color: var(--muted);
}

.badge--pending {
  background: rgba(255, 180, 0, 0.18);
  color: #b07a00;
}

.pairing-progress {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--accent, #f59e0b);
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent, #f59e0b) 9%, transparent);
}

.pairing-progress strong {
  display: block;
}

.pairing-progress p {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: 12px;
}

@media (prefers-reduced-motion: reduce) {
  .pairing-progress__spinner {
    animation: none;
  }
}

.device-list {
  display: grid;
  gap: 8px;
}

.device-item {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 10px 12px;
  display: grid;
  gap: 6px;
}

.device-item--revoked {
  opacity: 0.6;
}

.device-item__header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.device-item__fingerprint summary {
  cursor: pointer;
}

.device-item__fingerprint code {
  overflow-wrap: anywhere;
}

.device-item__label {
  font-weight: 600;
  font-size: 13px;
  flex: 1;
}

.device-item__badge {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 10px;
}

.device-item__action {
  margin-left: auto;
}

/* `margin-left: auto` puts it at the far end of the header row, away from every other control —
   this is the only destructive-looking thing on a revoked row and it should not sit under a thumb
   heading somewhere else. Muted until hovered, because it is housekeeping, not an alarm. */
.device-item__forget {
  margin-left: auto;
  background: none;
  border: none;
  cursor: pointer;
  padding: 0 4px;
  font-size: 16px;
  line-height: 1;
  color: var(--text-muted, #888);
  opacity: 0.6;
}

.device-item__forget:hover:not(:disabled) {
  opacity: 1;
  color: var(--danger, #e06c75);
}

.device-item__forget:disabled {
  cursor: default;
  opacity: 0.3;
}

.device-item__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11px;
  color: var(--muted);
}

/* Monospace so the groups line up when comparing against what the phone shows. */
.device-item__fingerprint {
  font-family: var(--font-mono, monospace);
  letter-spacing: 0.02em;
}

.device-item__connected {
  color: var(--success-fg, var(--success));
  font-weight: 600;
}

.device-item__paused {
  color: var(--warning-fg, var(--warning));
  font-weight: 600;
}

.device-item__actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.device-item__pause {
  color: var(--status-paused, #f0c028);
  border-color: var(--status-paused, #f0c028);
}

.device-item__pause:hover:not(:disabled) {
  background: color-mix(in srgb, var(--status-paused, #f0c028) 12%, transparent);
}

.device-item__resume {
  color: var(--success-fg, var(--success));
  border-color: var(--success, #4caf50);
}

.device-item__resume:hover:not(:disabled) {
  background: color-mix(in srgb, var(--success, #4caf50) 12%, transparent);
}

.device-item__actions button svg {
  width: 14px;
  height: 14px;
  vertical-align: -2px;
  margin-right: 4px;
}

.device-item__test-result {
  font-size: 11px;
  color: var(--muted);
  margin: 0;
}

.device-item__allowlist-form {
  display: grid;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border);
}
</style>
