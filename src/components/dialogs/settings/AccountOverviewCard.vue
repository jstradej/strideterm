<script setup lang="ts">
import { useAccountTabContext } from "./account-tab-context.js";

const context = useAccountTabContext();
const {
  props,
  auth,
  trialEndingSoon,
  trialEnded,
  countdownTone,
  trialCountdown,
  finiteAccessExpired,
  phase,
  stateCopy,
  account,
  intent,
  email,
  busy,
  bootstrapPreparing,
  act,
  submitContinue,
  pendingAction,
  signInUnavailableReason,
  entitlement,
  countdownDeadline,
  endedFiniteAccess,
  accessEnded,
  countdownAmount,
  countdownUnit,
  formatDateTime,
  endedTrialDeadline,
  countdownUsesHours,
  countdownSegmentsTotal,
  countdownSegmentsFilled,
  cancellationAt,
  cancellationCountdown,
  formatDate,
  hasActiveHostedAccess,
  openPhones,
  emit,
} = context;
</script>

<template>
  <div
    class="account-overview-card"
    :class="{
      'account-overview-card--trial-ending': trialEndingSoon && props.view === 'overview',
      'account-overview-card--trial-ended': trialEnded && props.view === 'overview',
      'account-overview-card--access-ending':
        countdownTone === 'orange' && !trialCountdown && props.view === 'overview',
      'account-overview-card--access-ended': finiteAccessExpired && props.view === 'overview',
    }"
  >
    <div>
      <p class="account-kicker">strIDEterm Mobile</p>
      <h3 v-if="phase === 'ready'">{{ stateCopy.title }}</h3>
      <h3 v-else>Take your desktop with you</h3>
      <p v-if="phase !== 'ready'" class="account-lead">
        Open terminals, follow tasks, and receive notifications on your phone.
      </p>
    </div>
    <template v-if="!account.available">
      <p class="account-note">Mobile account features are available in the desktop app.</p>
    </template>
    <template v-else-if="phase === 'unconfigured'">
      <p class="account-note account-note--warn">Mobile access is not configured in this build.</p>
    </template>
    <template v-else-if="phase === 'signed-out' || (phase === 'signing-in' && !auth)">
      <div class="onboarding-choice">
        <label :class="['onboarding-option', { 'onboarding-option--selected': intent === 'enrol-with-trial' }]">
          <input v-model="intent" type="radio" value="enrol-with-trial" />
          <span
            ><strong>Start with 14 days free</strong><small>Set up this desktop and explore Mobile first.</small></span
          >
        </label>
        <label :class="['onboarding-option', { 'onboarding-option--selected': intent === 'enrol' }]">
          <input v-model="intent" type="radio" value="enrol" />
          <span><strong>Sign in to an existing account</strong><small>Add this desktop to your account.</small></span>
        </label>
      </div>
      <label class="account-field"
        ><span>Email</span
        ><input v-model="email" type="email" autocomplete="username" :disabled="busy || bootstrapPreparing"
      /></label>
      <button
        type="button"
        class="button account-overview-card__action"
        :disabled="busy || bootstrapPreparing || !email || !account.state.signInAvailable"
        @click="act('continue', submitContinue)"
      >
        <span v-if="pendingAction === 'continue'" class="button-spinner" aria-hidden="true"></span>
        Continue with email
      </button>
      <p class="account-note">
        We'll email you a one-time sign-in link. The desktop app is free; Mobile includes a 14-day trial and requires a
        plan afterwards.
      </p>
      <button type="button" class="link account-restore" @click="intent = 'recover-uid'">
        Restore a previous enrolment
      </button>
      <p v-if="!account.state.signInAvailable" class="account-note account-note--warn">
        Signing in is not available in this build.<span v-if="signInUnavailableReason">
          {{ signInUnavailableReason }}</span
        >
      </p>
    </template>
    <template v-else-if="phase === 'enrolling'">
      <p class="account-note">
        Signed in as <strong>{{ account.state.ownerEmail }}</strong>. Finish adding this desktop.
      </p>
      <div class="account-actions">
        <button type="button" class="button" :disabled="busy" @click="act('enrol', () => account.enrol('register'))">
          Add this desktop
        </button>
        <button
          type="button"
          class="button button--ghost"
          :disabled="busy"
          @click="act('recover', () => account.enrol('recover-uid'))"
        >
          Restore enrolment
        </button>
      </div>
    </template>
    <template v-else-if="phase === 'ready'">
      <div class="account-overview-card__facts">
        <span>{{ account.state.ownerEmail }}</span>
        <span v-if="entitlement?.planLabel">{{ entitlement.planLabel }}</span>
      </div>
      <div
        v-if="countdownDeadline !== null || trialEnded || endedFiniteAccess"
        :class="[
          'trial-indicator',
          {
            'trial-indicator--ending': trialEndingSoon,
            'trial-indicator--warning': countdownTone === 'orange',
            'trial-indicator--critical': countdownTone === 'red' && !accessEnded,
            'trial-indicator--expired': accessEnded,
          },
        ]"
        role="status"
      >
        <div class="trial-indicator__heading">
          <span v-if="!accessEnded"
            ><strong>{{ countdownAmount }}</strong
            ><small>{{ countdownUnit }}</small></span
          >
          <span v-else class="trial-indicator__ended">
            {{ trialEnded ? "Mobile access has ended" : "Access has ended" }}
          </span>
          <small
            >{{ accessEnded ? "Ended" : trialCountdown ? "Ends" : "Access until" }}
            {{ formatDateTime(countdownDeadline ?? endedTrialDeadline ?? undefined) }}</small
          >
        </div>
        <div
          class="trial-indicator__track"
          :class="[`trial-indicator__track--${countdownTone}`, countdownUsesHours && 'trial-indicator__track--hours']"
          role="img"
          :aria-label="
            accessEnded
              ? `${trialCountdown ? 'Trial' : 'Mobile access'} ended; 0 of ${countdownSegmentsTotal} ${countdownUsesHours ? 'hours' : 'days'} remain.`
              : `${countdownAmount} ${countdownUnit}; ${countdownSegmentsFilled} of ${countdownSegmentsTotal} ${countdownUsesHours ? 'hour' : 'day'} segments filled.`
          "
        >
          <span
            v-for="segment in countdownSegmentsTotal"
            :key="segment"
            class="trial-indicator__segment"
            :class="{ 'trial-indicator__segment--filled': segment <= countdownSegmentsFilled }"
            aria-hidden="true"
          ></span>
        </div>
        <small v-if="accessEnded">Review your account to restore mobile access.</small>
        <small v-else>{{
          props.phoneCount > 0 ? "Manage your connected phones below." : "Connect your phone to get started."
        }}</small>
      </div>
      <div
        v-else-if="cancellationAt !== undefined && cancellationCountdown"
        class="trial-indicator cancellation-indicator"
        role="status"
      >
        <div class="trial-indicator__heading">
          <span
            ><strong v-if="cancellationCountdown.amount">{{ cancellationCountdown.amount }}</strong
            ><small>{{ cancellationCountdown.unit }}</small></span
          >
          <small>Cancels {{ formatDateTime(cancellationAt) }}</small>
        </div>
        <small>Mobile remains available until cancellation. The subscription will not renew.</small>
      </div>
      <p v-else-if="entitlement?.state === 'active' && entitlement?.renewalAt" class="account-note">
        Renews {{ formatDate(entitlement.renewalAt) }}
      </p>
      <p
        v-else-if="entitlement?.state === 'active' && entitlement?.source !== 'subscription' && entitlement?.notAfter"
        class="account-note"
      >
        Access until {{ formatDate(entitlement.notAfter) }}
      </p>
      <p v-if="entitlement?.state === 'past_due'" class="account-note account-note--warn">
        Update your payment details to keep Mobile access.
      </p>
      <p
        v-else-if="entitlement?.state === 'lapsed' || entitlement?.state === 'revoked'"
        class="account-note account-note--warn"
      >
        Mobile access has ended. Review your plan to restore it.
      </p>
      <p v-else-if="!entitlement" :class="['account-note', { 'account-note--warn': !busy }]">
        {{
          busy ? "Fetching your account details." : "Account details are unavailable right now. Try loading them again."
        }}
      </p>
      <div v-if="entitlement" class="account-actions">
        <button
          v-if="hasActiveHostedAccess && !accessEnded"
          type="button"
          class="button account-overview-card__action"
          @click="openPhones"
        >
          {{ props.phoneCount > 0 ? "Manage phones" : "Connect first phone" }}
        </button>
        <button
          type="button"
          :class="['button', { 'button--ghost': hasActiveHostedAccess && !accessEnded }]"
          @click="emit('navigate-account')"
        >
          {{
            accessEnded || (entitlement?.state !== "trial" && !hasActiveHostedAccess)
              ? "Review account"
              : entitlement?.state === "trial"
                ? "View plans"
                : "Plan and account"
          }}
        </button>
      </div>
      <button
        v-else-if="!busy"
        type="button"
        class="button button--ghost account-overview-card__action"
        :disabled="busy"
        @click="account.refreshOverview()"
      >
        Retry
      </button>
    </template>
  </div>
</template>

<style scoped src="./settings-account-tab.css"></style>

<style scoped>
.account-overview-card {
  display: grid;
  gap: 14px;
  padding: clamp(18px, 3vw, 28px);
  border: 1px solid color-mix(in srgb, var(--accent, #f2a63b) 28%, var(--border, #333));
  border-radius: 12px;
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent, #f2a63b) 9%, transparent), transparent 65%);
}
.account-overview-card--trial-ending {
  border-color: color-mix(in srgb, var(--warn, #d08a34) 60%, var(--border, #333));
  background: linear-gradient(135deg, color-mix(in srgb, var(--warn, #d08a34) 10%, transparent), transparent 65%);
}
.account-overview-card--access-ending {
  border-color: color-mix(in srgb, var(--warn, #d08a34) 60%, var(--border, #333));
  background: linear-gradient(135deg, color-mix(in srgb, var(--warn, #d08a34) 10%, transparent), transparent 65%);
}
.account-overview-card--trial-ended {
  border-color: color-mix(in srgb, var(--danger, #e05252) 68%, var(--border, #333));
  background: linear-gradient(135deg, color-mix(in srgb, var(--danger, #e05252) 13%, transparent), transparent 65%);
}
.account-overview-card--access-ended {
  border-color: color-mix(in srgb, var(--danger, #e05252) 68%, var(--border, #333));
  background: linear-gradient(135deg, color-mix(in srgb, var(--danger, #e05252) 13%, transparent), transparent 65%);
}
.account-overview-card--trial-ended .account-kicker,
.account-overview-card--trial-ended h3,
.account-overview-card--access-ended .account-kicker,
.account-overview-card--access-ended h3 {
  color: var(--danger, #e05252);
}
.account-kicker {
  margin: 0 0 5px;
  color: var(--accent, #f2a63b);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.account-overview-card h3 {
  font-size: 21px;
  font-weight: 650;
}
.account-lead {
  max-width: 54ch;
  margin: 7px 0 0;
  color: var(--text, #f2f2f2);
  font-size: 13px;
  line-height: 1.55;
}
.onboarding-option {
  display: flex;
  gap: 9px;
  min-width: 0;
  padding: 11px;
  border: 1px solid var(--border, #333);
  border-radius: 8px;
  cursor: pointer;
  background: color-mix(in srgb, var(--panel) 94%, rgba(var(--tint), 0.04));
}
.onboarding-option--selected {
  border-color: color-mix(in srgb, var(--accent, #f2a63b) 72%, var(--border, #333));
  background: color-mix(in srgb, var(--accent, #f2a63b) 10%, transparent);
}
.onboarding-option input[type="radio"] {
  flex: 0 0 16px;
  align-self: center;
  width: 16px;
  min-width: 16px;
  max-width: 16px;
  height: 16px;
  min-height: 16px;
  max-height: 16px;
  margin: 0;
  padding: 0;
  accent-color: var(--accent, #f2a63b);
}
.onboarding-option span {
  display: grid;
  gap: 3px;
  color: var(--text);
  letter-spacing: normal;
  text-transform: none;
}
.onboarding-option strong,
.onboarding-option small {
  letter-spacing: normal;
  text-transform: none;
}
.onboarding-option small {
  color: var(--muted);
  line-height: 1.35;
}
.account-restore {
  justify-self: start;
}
.account-overview-card__action {
  justify-self: start;
}
.account-overview-card__facts {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  color: color-mix(in srgb, var(--muted) 45%, var(--text));
  font-size: 12px;
}
.trial-indicator {
  display: grid;
  gap: 6px;
  font-size: 12px;
}
.trial-indicator--ending {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--warn, #d08a34) 45%, var(--border, #333));
  border-radius: 8px;
  background: color-mix(in srgb, var(--warn, #d08a34) 8%, transparent);
}
.trial-indicator--ending .trial-indicator__heading > span :is(strong, small) {
  color: var(--warn, #d08a34);
}
.trial-indicator--warning {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--warn, #d08a34) 45%, var(--border, #333));
  border-radius: 8px;
  background: color-mix(in srgb, var(--warn, #d08a34) 8%, transparent);
}
.trial-indicator--warning .trial-indicator__heading > span :is(strong, small) {
  color: var(--warn, #d08a34);
}
.trial-indicator--critical {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--danger, #e05252) 55%, var(--border, #333));
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger, #e05252) 9%, transparent);
}
.trial-indicator--critical .trial-indicator__heading > span :is(strong, small) {
  color: var(--danger, #e05252);
}
.trial-indicator--expired {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--danger, #e05252) 55%, var(--border, #333));
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger, #e05252) 9%, transparent);
}
.trial-indicator--expired .trial-indicator__ended,
.trial-indicator--expired .trial-indicator__heading > small {
  color: var(--danger, #e05252);
}
.trial-indicator__ended {
  font-weight: 600;
}
.trial-indicator__heading {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 12px;
}
.trial-indicator__heading > span {
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.trial-indicator__heading > span strong {
  color: var(--text, #f2f2f2);
  font-size: 30px;
  line-height: 1;
}
.trial-indicator__heading > span small {
  color: var(--text, #f2f2f2);
  font-weight: 600;
}
.trial-indicator__track {
  display: grid;
  grid-template-columns: repeat(14, minmax(0, 1fr));
  gap: 3px;
  height: 9px;
}
.trial-indicator__track--hours {
  grid-template-columns: repeat(24, minmax(0, 1fr));
  gap: 2px;
}
.trial-indicator__segment {
  height: 100%;
  min-width: 0;
  border-radius: 2px;
  background: var(--border, #333);
}
.trial-indicator__track--red .trial-indicator__segment {
  background: color-mix(in srgb, var(--danger, #e05252) 30%, var(--border, #333));
}
.trial-indicator__track--green .trial-indicator__segment--filled {
  background: var(--success, #49a876);
}
.trial-indicator__track--orange .trial-indicator__segment--filled {
  background: var(--warn, #d08a34);
}
.trial-indicator__track--red .trial-indicator__segment--filled {
  background: var(--danger, #e05252);
}
.trial-indicator small {
  color: color-mix(in srgb, var(--muted) 45%, var(--text));
  font-size: 11px;
}
.cancellation-indicator {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--warn, #d08a34) 45%, var(--border, #333));
  border-radius: 8px;
  background: color-mix(in srgb, var(--warn, #d08a34) 8%, transparent);
}
.cancellation-indicator .trial-indicator__heading > span :is(strong, small) {
  color: var(--warn, #d08a34);
}
</style>
