<script setup lang="ts">
import { useAccountTabContext } from "./account-tab-context.js";

const context = useAccountTabContext();
const {
  stateCopy,
  account,
  rememberedOwnerEmail,
  overview,
  entitlement,
  busy,
  formatDate,
  cancellationAt,
  formatDateTime,
  cancellationCountdown,
  canChoosePlan,
  startPurchase,
  canStartTrial,
  startTrialFlow,
  trialIneligibilityMessage,
  retryPendingCheckout,
  copyCheckoutLink,
  checkoutLinkCopied,
  startPortal,
} = context;
</script>

<template>
  <section class="account-section account-section--plan">
    <header class="account-header">
      <div>
        <p class="account-section__eyebrow">Plan and billing</p>
        <h4 :class="`account-state account-state--${stateCopy.tone}`">{{ stateCopy.title }}</h4>
        <p class="account-note account-owner-identity">
          <strong v-if="account.state.ownerEmail">Signed in as {{ account.state.ownerEmail }}</strong>
          <strong v-else-if="rememberedOwnerEmail">Signed in as {{ rememberedOwnerEmail }}</strong>
          <strong v-else-if="overview?.accountDisplay">Account {{ overview.accountDisplay }}</strong>
          <span v-else>Account email unavailable</span>
          <small v-if="!account.state.ownerEmail && rememberedOwnerEmail"
            >Login email remembered on this computer</small
          >
          <small v-else-if="!account.state.ownerEmail && overview?.accountDisplay"
            >Email partly hidden for privacy</small
          >
          <span>{{ entitlement?.planLabel ?? "strIDEterm" }}</span>
        </p>
      </div>
      <button
        type="button"
        class="button button--ghost button--small"
        :disabled="busy"
        @click="account.refreshOverview()"
      >
        Refresh
      </button>
    </header>

    <!-- The dates, as dates -->
    <dl class="account-facts">
      <template v-if="entitlement?.state === 'trial'">
        <dt>Trial ends</dt>
        <dd>{{ formatDate(entitlement?.notAfter) }}</dd>
      </template>
      <template v-else-if="cancellationAt !== undefined">
        <dt>Cancels on</dt>
        <dd>{{ formatDateTime(cancellationAt) }}</dd>
      </template>
      <template v-else-if="entitlement?.renewalAt">
        <dt>Renews</dt>
        <dd>{{ formatDate(entitlement?.renewalAt) }}</dd>
      </template>
      <template
        v-else-if="entitlement?.notAfter && (entitlement?.state !== 'active' || entitlement?.source !== 'subscription')"
      >
        <dt>Access until</dt>
        <dd>{{ formatDate(entitlement?.notAfter) }}</dd>
      </template>
    </dl>

    <p v-if="cancellationCountdown" class="account-note account-note--warn cancellation-countdown" role="status">
      <strong v-if="cancellationCountdown.amount"
        >{{ cancellationCountdown.amount }} {{ cancellationCountdown.unit }}.</strong
      >
      <strong v-else>{{ cancellationCountdown.unit }}.</strong>
      Mobile remains available until cancellation; this subscription will not renew.
    </p>

    <p v-if="entitlement?.state === 'past_due'" class="account-note account-note--warn">
      A payment did not go through. Everything local keeps working; update the payment method in the billing portal to
      keep the hosted features.
    </p>
    <p
      v-else-if="entitlement?.state === 'lapsed' || entitlement?.state === 'revoked'"
      class="account-note account-note--warn"
    >
      The hosted features are off. Your terminals, workspaces, the LAN server and Quick Tunnel are free and unaffected.
    </p>

    <!-- Offers: server-supplied, never a price this client assembled -->
    <div v-if="overview?.billingConfigured && canChoosePlan" class="account-offers">
      <button
        v-for="(offer, index) in overview?.offers ?? []"
        :key="offer.offerId"
        type="button"
        :class="['button', { 'button--ghost': index > 0 }]"
        :disabled="busy || account.checkoutRequestInFlight || account.checkoutPendingOfferId !== null"
        @click="startPurchase(offer.offerId)"
      >
        {{ offer.billingPeriod === "annual" ? "Subscribe yearly" : "Subscribe monthly" }} —
        {{ offer.formattedPrice }}
      </button>
      <button v-if="canStartTrial" type="button" class="button button--ghost" :disabled="busy" @click="startTrialFlow">
        Start 14-day trial
      </button>
    </div>
    <p v-if="trialIneligibilityMessage" class="account-note account-note--warn">
      {{ trialIneligibilityMessage }}
    </p>
    <p v-if="account.checkoutRequestInFlight && canChoosePlan" class="account-note" role="status" aria-live="polite">
      Preparing checkout…
    </p>
    <div v-else-if="account.checkoutPendingOfferId && canChoosePlan" class="account-offers">
      <p class="account-note account-note--warn" role="status" aria-live="polite">
        A checkout request is still pending. Another plan cannot be started until this one is resolved.
      </p>
      <button
        type="button"
        class="button button--ghost"
        :disabled="busy || account.checkoutRequestInFlight"
        @click="retryPendingCheckout"
      >
        Retry this checkout
      </button>
    </div>
    <div v-if="account.checkoutLinkAvailable && canChoosePlan" class="account-offers">
      <p class="account-note">
        The checkout opened in your browser. If the page could not start, copy the link and try it in another browser.
      </p>
      <button
        type="button"
        class="button button--ghost"
        :disabled="busy || account.checkoutRequestInFlight"
        @click="copyCheckoutLink"
      >
        {{ checkoutLinkCopied ? "Checkout link copied" : "Copy checkout link" }}
      </button>
    </div>
    <button
      v-if="overview?.billingConfigured && entitlement?.source === 'subscription'"
      type="button"
      :class="['button', { 'button--ghost': canChoosePlan }]"
      :disabled="busy"
      @click="startPortal"
    >
      Manage billing
    </button>
    <p v-else-if="!overview?.billingConfigured" class="account-note">Subscriptions are not available in this build.</p>

    <p v-if="entitlement?.source === 'subscription'" class="account-note account-note--muted">
      Payment methods, invoices and cancellation are handled in the billing portal.
    </p>
  </section>
</template>

<style scoped src="./settings-account-tab.css"></style>

<style scoped>
.cancellation-countdown {
  margin-top: 10px;
}
.account-state--warn {
  color: var(--warn, #d08a34);
}
.account-state--muted {
  color: var(--muted);
}
.account-section--plan {
  border-color: color-mix(in srgb, var(--accent, #f2a63b) 24%, var(--border, #333));
}
.account-section__eyebrow {
  margin: 0 0 3px;
  color: var(--muted);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.account-offers {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.account-facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 2px 12px;
  margin: 0;
  font-size: 12px;
}
</style>
