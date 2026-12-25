<script setup lang="ts">
import type { ComputedRef } from "vue";
import { useAccountTabContext } from "./account-tab-context.js";

const context = useAccountTabContext();
const {
  confirmNextStepCopy,
  busy,
  act,
  account,
  pendingAction,
  confirmButtonLabel,
  signInNextStepCopy,
  expiresInMinutes,
  resendInSeconds,
  showPaste,
  pastedLink,
  submitPastedLink,
} = context;
// The page renders this panel only while a sign-in attempt is open.
const auth = context.auth as ComputedRef<NonNullable<(typeof context.auth)["value"]>>;
</script>

<template>
  <div class="account-confirm account-auth" tabindex="-1">
    <template v-if="auth.phase === 'sending'">
      <h4>Sending a sign-in link…</h4>
      <p class="account-note">To {{ auth.email }}.</p>
    </template>

    <template v-else-if="auth.phase === 'awaiting-confirmation'">
      <h4>Email confirmed — finish on this computer</h4>
      <p class="account-note">
        You opened the link sent to <strong>{{ auth.email }}</strong>, so that address is confirmed. Nothing has
        happened on this computer yet.
      </p>
      <p class="account-note">{{ confirmNextStepCopy }}</p>
      <p class="account-note account-note--muted">
        Not your address, or you did not ask for this link? Choose Cancel — nothing on this computer changes.
      </p>
      <div class="account-actions">
        <button type="button" class="button" :disabled="busy" @click="act('confirm', () => account.confirmSignIn())">
          <span v-if="pendingAction === 'confirm'" class="button-spinner" aria-hidden="true"></span>
          {{ confirmButtonLabel }}
        </button>
        <button type="button" class="button button--ghost" :disabled="busy" @click="account.cancelSignIn()">
          Cancel
        </button>
      </div>
    </template>

    <template v-else-if="auth.phase === 'verifying'">
      <h4>Signing in…</h4>
      <p class="account-note">Checking the link and this computer's account.</p>
    </template>

    <template v-else>
      <h4>Check your email</h4>
      <!-- "SENT", NEVER "DELIVERED" (plan §8, Fáze 3). A successful request to the identity
         service is not evidence that a message arrived — and with enumeration protection on,
         it is not even evidence that the address exists. -->
      <!-- AND "UNKNOWN" IS A THIRD ANSWER (F03). When the send request went out and no answer
         came back, this desktop cannot claim it was sent and must not claim it failed: the
         message may be in the mailbox, and the attempt is still completable. Asking for another
         one invalidates whatever did arrive (phase-0 row 26), so checking comes first. -->
      <p v-if="auth.sendOutcome === 'unknown'" class="account-note account-note--warn">
        The sign-in service did not confirm whether the link to <strong>{{ auth.email }}</strong> was sent. It may have
        arrived anyway — check that mailbox, including the spam folder, and open the newest message. Only ask for
        another link if nothing is there: a new one stops the older link working.
      </p>
      <p v-else class="account-note">
        A sign-in link was sent to <strong>{{ auth.email }}</strong>. Open it on this computer or on your phone — either
        finishes the sign-in here. If it is not there, check the spam folder.
      </p>
      <p v-if="signInNextStepCopy" class="account-note">{{ signInNextStepCopy }}</p>
      <p class="account-note account-note--muted">
        The link works for about {{ expiresInMinutes }} more minute{{ expiresInMinutes === 1 ? "" : "s" }}. If you ask
        for another one, only the newest message works.
      </p>
      <p v-if="auth.manualOnly" class="account-note account-note--warn">
        The sign-in service could not be reached, so this link cannot be confirmed in the browser. Paste the whole link
        below instead.
      </p>
      <div class="account-actions">
        <button
          type="button"
          class="button button--ghost"
          :disabled="busy || resendInSeconds > 0"
          @click="act('resend', () => account.resendSignIn())"
        >
          <span v-if="pendingAction === 'resend'" class="button-spinner" aria-hidden="true"></span>
          {{ resendInSeconds > 0 ? `Send it again in ${resendInSeconds}s` : "Send it again" }}
        </button>
        <button type="button" class="button button--ghost" :disabled="busy" @click="account.cancelSignIn()">
          Use a different address
        </button>
        <button type="button" class="link" @click="showPaste = !showPaste">
          {{ showPaste ? "Hide" : "Paste the link from the email" }}
        </button>
      </div>
      <div v-if="showPaste || auth.manualOnly" class="account-paste">
        <label class="account-field">
          <span>Paste the whole sign-in link from the email</span>
          <input
            v-model="pastedLink"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :disabled="busy"
            placeholder="https://…"
          />
        </label>
        <button type="button" class="button" :disabled="busy || !pastedLink" @click="act('paste', submitPastedLink)">
          <span v-if="pendingAction === 'paste'" class="button-spinner" aria-hidden="true"></span>
          Use this link
        </button>
        <!-- WHERE THE LINK ACTUALLY IS, because selecting the words does not get it. Phase 0's
           delivery step read a real message: the sign-in mail is `multipart/alternative`, its
           HTML part carries the whole URL in ONE anchor whose text is "Sign in to …", and its
           plain-text alternative carries that same text and NO URL at all. So a person who
           selects and copies what they can see pastes a sentence here and meets `invalid-code`
           for a reason nothing on this page would have explained. -->
        <p class="account-note account-note--muted">
          The message shows the link as words to click, not as an address — copy the link itself (right-click it and
          choose to copy the address). strIDEterm reads the link and never opens it. The field is cleared as soon as it
          is used.
        </p>
      </div>
      <p class="account-note account-note--muted">
        Cancelling stops this computer waiting for the link. It does not make the link itself stop working — only the
        sign-in service decides that.
      </p>
    </template>
  </div>
</template>

<style scoped src="./settings-account-tab.css"></style>
