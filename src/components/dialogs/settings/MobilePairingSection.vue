<template>
  <fieldset class="mobile-tab__mutation-group" :disabled="paused">
    <div v-if="pairingSas" ref="sasBlock" class="pairing-sas">
      <p class="pairing-sas__title">Enter the code shown on the phone</p>
      <p class="pairing-sas__hint">
        The phone calling itself “{{ pairingSas.label || "the new device" }}” is showing an 8-digit code. Type it here.
        Only a phone in your hand can give you the right one.
      </p>
      <div class="pairing-sas__field">
        <input
          :value="typedSas"
          class="settings-input pairing-sas__input"
          data-testid="pairing-sas-input"
          type="text"
          inputmode="numeric"
          pattern="[0-9]{4} [0-9]{4}"
          autocomplete="off"
          spellcheck="false"
          aria-label="8-digit code shown on the phone"
          :disabled="approvalBusy"
          @input="emit('sas-input', $event)"
          @keyup.enter="emit('submit-sas')"
        />
        <span class="pairing-sas__slots" data-testid="pairing-sas-slots" aria-hidden="true">{{ sasSlotGuide }}</span>
      </div>
      <p v-if="approvalError" class="pairing-sas__error">{{ approvalError }}</p>
      <div class="pairing-sas__actions">
        <button
          type="button"
          class="button button--primary"
          :disabled="approvalBusy || sasDigitCount !== SAS_DIGITS"
          title="Activate this device. Enabled once you have typed all 8 digits of the code the phone shows."
          @click="emit('submit-sas')"
        >
          <span v-if="approvalBusy" class="mobile-tab__spinner" aria-hidden="true"></span>
          {{ approvalBusy ? "Activating…" : "Activate" }}
        </button>
        <button
          type="button"
          class="button button--danger"
          :disabled="approvalBusy"
          title="Revoke this device. Its cloud access, token and queued commands are removed."
          @click="emit('reject', 'sas-mismatch')"
        >
          Mismatch — revoke
        </button>
        <button
          type="button"
          class="button button--ghost"
          :disabled="approvalBusy"
          title="Decide later. The device stays inactive and is revoked automatically if you never confirm."
          @click="emit('dismiss-sas')"
        >
          Decide later
        </button>
      </div>
    </div>

    <!-- Pairing.

   HIDDEN WHILE A CODE IS PENDING, so the code takes the place on screen the QR had. The
   person has just held their phone up to that QR; the next thing they are told to do is
   compare a code, and leaving the QR (and a second "+ Pair device" button) below it left
   them scrolling a long tab looking for the one step that was actually theirs. "Decide
   later" brings this back. -->
    <div v-if="!pairingSas" class="pairing-section">
      <!--
  PAIR FIRST, NARROW LATER (and most people never will).

  This used to open with twelve checkboxes — one row of profiles and one row of capabilities,
  in identical boxes with no headings, so "Default" read as a sibling of "Receive
  notifications" and the two questions looked like one list. They were also all ticked
  already, which is the tell: the screen was asking a question whose answer it had itself
  filled in. So the grant is stated in a sentence, the button is the next thing, and the
  twelve boxes are behind a disclosure for the person who actually came to restrict
  something. Nothing is removed — `Edit access` on the device row does the same job after
  the fact, which is where a real "this phone should not touch that profile" decision tends
  to get made anyway.
  -->
      <template v-if="!hasActivePairing">
        <p v-if="pairingExpired" class="mobile-tab__error" role="status">
          This pairing code expired. Generate a new one to continue.
        </p>
        <p class="pairing-section__label">
          The new phone gets <strong>{{ pairingGrantSummary }}</strong>. You can change that per device afterwards, with
          <em>Edit access</em>.
        </p>
        <button
          type="button"
          class="button pairing-section__action"
          :disabled="!canStartPairing || pairingBusy"
          :title="
            pairingUnavailableReason ||
            'Generate a single-use QR code. Valid for 120 seconds — scan it with strIDEterm Mobile\'s Pair device screen.'
          "
          @click="emit('start-pairing')"
        >
          {{ pairingBusy ? "Creating…" : pairingExpired ? "Generate new code" : "Pair a phone" }}
        </button>
        <button
          v-if="mobileDeviceCount > 0"
          type="button"
          class="button button--ghost pairing-section__action"
          @click="addPhoneSetupOpen = false"
        >
          Close setup
        </button>
        <p v-if="pairingError" class="mobile-tab__error">{{ pairingError }}</p>
        <details class="disclosure pairing-limits">
          <summary class="pairing-limits__summary">Limit what this phone may use</summary>
          <p class="pairing-section__label">
            All current and future profiles are included. Exclude individual profiles with Edit access after pairing.
          </p>
          <p class="pairing-section__label">What it may do</p>
          <div class="pairing-picker">
            <label v-for="cap in CAPABILITY_OPTIONS" :key="cap.id" class="pairing-picker__option" :title="cap.title">
              <input v-model="pairingCapabilities" type="checkbox" :value="cap.id" />
              <span>{{ cap.label }}</span>
            </label>
          </div>
        </details>
      </template>
      <div v-else ref="pairingQr" class="pairing-qr">
        <!--
    OVER the code, not instead of it. Between the scan and the SAS appearing this desktop
    recomputes the key proof, checks the grants against what the human ticked and writes the
    record — and the screen used to show an unchanged QR for the whole of it, which is
    indistinguishable from a scan that did nothing. The code stays underneath because the
    work can still be REJECTED, and the next thing to do then is scan the same code again.
  -->
        <div class="pairing-qr__frame">
          <img v-if="qrDataUrl" :src="qrDataUrl" alt="Mobile pairing QR code" class="pairing-qr__img" />
          <div v-if="claimInFlight" class="pairing-qr__working" role="status" aria-live="polite">
            <span class="pairing-qr__spinner" aria-hidden="true"></span>
            <span class="pairing-qr__working-label">Checking the phone…</span>
          </div>
        </div>
        <div class="pairing-qr__instructions">
          <span class="pairing-qr__step">Step 2 of 3</span>
          <h3>Scan this code</h3>
          <p>Open strIDEterm Mobile on your phone, then choose <strong>Pair device</strong>.</p>
          <p class="pairing-qr__meta" title="The QR contains a single-use invitation.">
            <template v-if="claimInFlight">Phone found. Verifying its key…</template>
            <template v-else
              >Expires in <strong>{{ countdownSeconds }}s</strong>.</template
            >
          </p>
          <button type="button" class="button button--ghost" @click="emit('cancel-pairing')">Cancel</button>
        </div>
      </div>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
import { ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import { CAPABILITY_OPTIONS, SAS_DIGITS, type MobileCapability } from "./useMobilePairing.js";

defineProps<{
  paused: boolean;
  pairingSas: ReturnType<typeof useAppStore>["mobilePairingSas"];
  typedSas: string;
  sasDigitCount: number;
  sasSlotGuide: string;
  approvalBusy: boolean;
  approvalError: string;
  // A flag only: the invitation itself carries a secret and stays in the panel.
  hasActivePairing: boolean;
  pairingExpired: boolean;
  pairingGrantSummary: string;
  canStartPairing: boolean;
  pairingBusy: boolean;
  pairingUnavailableReason: string;
  pairingError: string;
  mobileDeviceCount: number;
  qrDataUrl: string;
  claimInFlight: boolean;
  countdownSeconds: number;
}>();
const emit = defineEmits<{
  "sas-input": [event: Event];
  "submit-sas": [];
  reject: [reason: "sas-mismatch"];
  "dismiss-sas": [];
  "start-pairing": [];
  "cancel-pairing": [];
}>();
const pairingCapabilities = defineModel<MobileCapability[]>("pairingCapabilities", { required: true });
const addPhoneSetupOpen = defineModel<boolean>("addPhoneSetupOpen", { required: true });

// Handed up to the panel, which scrolls to whichever of the two has just appeared.
const sasBlock = ref<HTMLElement | null>(null);
const pairingQr = ref<HTMLElement | null>(null);
defineExpose({ sasBlock, pairingQr });
</script>

<style scoped src="./mobile-connection-panel.css"></style>

<style scoped>
.pairing-section {
  display: grid;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
}

.pairing-sas {
  display: grid;
  justify-items: start;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--accent);
  border-radius: 6px;
}

.pairing-sas__title {
  font-size: 13px;
  font-weight: 600;
  margin: 0;
}

.pairing-sas__field {
  position: relative;
  font-family: var(--font-mono, monospace);
  font-size: 22px;
  line-height: 1.4;
  letter-spacing: 0.14em;
  width: calc(9ch + 9 * 0.14em + 26px);
  max-width: 100%;
}

.pairing-sas__input {
  font: inherit;
  letter-spacing: inherit;
  width: 100%;
  padding: 8px 10px;
  box-sizing: border-box;
}

.pairing-sas__slots {
  position: absolute;
  inset-inline-start: 11px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted);
  white-space: pre;
  pointer-events: none;
  user-select: none;
}

.pairing-sas__hint {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
  margin: 0;
}

.pairing-sas__error {
  font-size: 12px;
  color: var(--danger, #c0392b);
  line-height: 1.5;
  margin: 0;
}

.pairing-sas__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.pairing-section__label {
  font-size: 12px;
  color: var(--muted);
  margin: 0;
}

.pairing-section__action {
  justify-self: start;
}

/* The optional narrowing. Same disclosure idiom as the tab's Advanced tail, one level in. */
.pairing-limits[open] {
  display: grid;
  gap: 6px;
}

.pairing-limits__summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--muted);
  user-select: none;
}

.pairing-limits__summary:hover {
  color: var(--fg, inherit);
}

.pairing-picker {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  gap: 6px 12px;
}

.pairing-picker__option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 5px 7px;
  border-radius: 5px;
  cursor: pointer;
}

.pairing-picker__option:hover {
  background: color-mix(in srgb, var(--fg, #fff) 5%, transparent);
}

.pairing-picker__option input {
  flex: 0 0 auto;
  width: auto;
  margin: 2px 0 0;
  padding: 0;
  accent-color: var(--accent);
}

.pairing-picker__option span {
  min-width: 0;
  overflow-wrap: anywhere;
}

.pairing-qr {
  display: grid;
  grid-template-columns: auto minmax(180px, 1fr);
  align-items: center;
  gap: 8px;
}

.pairing-qr__instructions {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 4px 8px;
}

.pairing-qr__instructions h3,
.pairing-qr__instructions p {
  margin: 0;
}

.pairing-qr__instructions h3 {
  font-size: 16px;
}

.pairing-qr__instructions > p:not(.pairing-qr__meta) {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.45;
}

.pairing-qr__step {
  color: var(--accent);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

@media (max-width: 620px) {
  .pairing-qr {
    grid-template-columns: 1fr;
    justify-items: start;
  }
  .pairing-qr__instructions {
    padding: 0;
  }
}

/*
 * Rendered at its NATURAL size, and never scaled down.
 *
 * This code is read by a phone camera pointed at a monitor, and the payload is large — version,
 * pairing id, a 256-bit secret, a 256-bit key-proof challenge, two device ids, a label, a public key
 * and a fingerprint — so the symbol has a high version and therefore many small modules. At the
 * previous fixed 200px the generated bitmap (six device pixels per module) was being downscaled by
 * more than half, which does not merely make it smaller: interpolation blends adjacent modules into
 * grey and destroys the edges a decoder looks for. Scanning it off a screen was close to impossible.
 *
 * `max-width` keeps a narrow dialog from reintroducing the same downscale, and `pixelated` means
 * that if it ever does happen the modules stay square instead of being blurred together.
 */
.pairing-qr__img {
  width: auto;
  height: auto;
  max-width: 100%;
  image-rendering: pixelated;
  background: white;
  padding: 12px;
  border-radius: 6px;
}

.pairing-qr__meta {
  font-size: 12px;
  color: var(--muted);
  margin: 0;
}

.pairing-qr__frame {
  position: relative;
  display: inline-block;
  line-height: 0;
}

/* Covers the code rather than replacing it, and dims rather than hides: the symbol stays legible
   underneath, so a user who scanned a moment too early can still see what they scanned. */
.pairing-qr__working {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: rgb(0 0 0 / 62%);
  border-radius: 4px;
  line-height: 1.3;
}

.pairing-qr__working-label {
  font-size: 12px;
  color: #fff;
}

.pairing-qr__spinner {
  width: 22px;
  height: 22px;
  border: 2px solid rgb(255 255 255 / 35%);
  border-top-color: #fff;
  border-radius: 50%;
  animation: pairing-qr-spin 0.8s linear infinite;
}

@keyframes pairing-qr-spin {
  to {
    transform: rotate(360deg);
  }
}

/* Respecting the OS setting rather than spinning regardless: the label alone still answers the
   question the spinner is there to answer. */
@media (prefers-reduced-motion: reduce) {
  .pairing-qr__spinner {
    animation: none;
  }
}

.button--danger {
  color: var(--danger);
  border-color: var(--danger);
}

.button--danger:hover {
  background: rgba(255, 60, 60, 0.1);
}
</style>
