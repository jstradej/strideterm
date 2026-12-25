<script setup lang="ts">
import { useAccountTabContext } from "./account-tab-context.js";

const context = useAccountTabContext();
const {
  showSignOut,
  showDelete,
  signOutConfirmation,
  deleteConfirmation,
  acceptedDeletion,
  account,
  rememberedOwnerEmail,
  overview,
  busy,
  pendingAction,
  openSignOut,
  openDelete,
  needsReauth,
  auth,
  closeSignOut,
  email,
  requestSignOutReauth,
  resendInSeconds,
  act,
  showPaste,
  pastedLink,
  submitPastedLink,
  errorMessage,
  submitSignOut,
  confirmationPhrase,
  closeDelete,
  requestDeleteReauth,
  submitDelete,
} = context;
</script>

<template>
  <details
    class="account-section account-disclosure account-disclosure--danger"
    :open="showSignOut || showDelete || signOutConfirmation || deleteConfirmation || acceptedDeletion"
  >
    <summary>
      <span
        ><strong>Sign out or close account</strong><small>Actions that disconnect devices or remove data</small></span
      >
    </summary>
    <p class="account-owner-identity">
      <strong v-if="account.state.ownerEmail">Signed in as {{ account.state.ownerEmail }}</strong>
      <strong v-else-if="rememberedOwnerEmail">Signed in as {{ rememberedOwnerEmail }}</strong>
      <strong v-else-if="overview?.accountDisplay">Account {{ overview.accountDisplay }}</strong>
      <span v-else>The account email is unavailable. Enter it when asked to sign in again.</span>
      <small v-if="!account.state.ownerEmail && rememberedOwnerEmail">Login email remembered on this computer</small>
      <small v-else-if="!account.state.ownerEmail && overview?.accountDisplay">Email partly hidden for privacy</small>
    </p>
    <div v-if="!acceptedDeletion" class="account-danger">
      <div class="account-action-choice">
        <div>
          <strong>Sign out</strong><small>Remove hosted access from this desktop; keep the account open.</small>
        </div>
        <button
          type="button"
          class="button button--ghost"
          :disabled="busy || pendingAction !== null"
          title="Removes hosted access from this desktop. Your account remains open."
          @click="openSignOut"
        >
          Sign out of this desktop
        </button>
      </div>
      <div class="account-action-choice account-action-choice--delete">
        <div><strong>Delete account</strong><small>Permanently close the account and remove its data.</small></div>
        <button
          type="button"
          class="button button--danger"
          :disabled="busy || pendingAction !== null"
          title="Permanently closes the account and removes its data."
          @click="openDelete"
        >
          Delete account
        </button>
      </div>
    </div>

    <div v-if="showSignOut" class="account-confirm">
      <h5>Sign out of this desktop?</h5>
      <p v-if="(overview?.mobileDevices ?? []).some((device) => device.state === 'active')">
        This removes this desktop from the account. Any phones paired to this desktop will disconnect and need to be
        paired again if you sign it back in. Local terminals keep working.
      </p>
      <p v-else>
        This removes hosted access from this desktop. Your account, subscription and other devices stay as they are.
        Local terminals keep working.
      </p>
      <div v-if="needsReauth || signOutConfirmation" class="account-reauth account-reauth--inline">
        <p class="account-note account-note--warn">
          Confirm the link in the email to sign out this desktop automatically.
        </p>
        <p v-if="signOutConfirmation" class="account-note" role="status" aria-live="polite">
          {{
            auth?.phase === "sending"
              ? "Sending confirmation email…"
              : auth?.phase === "verifying"
                ? "Verifying email and signing out…"
                : `Confirm the link sent to ${auth?.email}; this desktop will sign out automatically.`
          }}
        </p>
        <button
          v-if="signOutConfirmation"
          type="button"
          class="button button--ghost"
          :disabled="busy"
          @click="closeSignOut"
        >
          Cancel confirmation
        </button>
        <label v-if="!signOutConfirmation && !account.state.ownerEmail" class="account-field">
          <span>Your account email</span>
          <input v-model="email" type="email" autocomplete="username" :disabled="busy" />
        </label>
        <button
          v-if="!signOutConfirmation"
          type="button"
          class="button"
          :disabled="busy || pendingAction !== null || (!account.state.ownerEmail && !email)"
          @click="requestSignOutReauth"
        >
          <span v-if="pendingAction === 'signout-reauth'" class="button-spinner" aria-hidden="true"></span>
          Send confirmation and sign out
        </button>
        <div
          v-if="signOutConfirmation && auth && auth.phase !== 'sending' && auth.phase !== 'verifying'"
          class="account-actions account-action-followup"
        >
          <button
            type="button"
            class="button button--ghost"
            :disabled="busy || resendInSeconds > 0"
            @click="act('resend', () => account.resendSignIn())"
          >
            {{ resendInSeconds > 0 ? `Resend in ${resendInSeconds}s` : "Resend email" }}
          </button>
          <button type="button" class="button button--ghost" :disabled="busy" @click="showPaste = !showPaste">
            {{ showPaste ? "Hide link field" : "Paste email link" }}
          </button>
        </div>
        <div v-if="signOutConfirmation && auth && (showPaste || auth.manualOnly)" class="account-paste">
          <label class="account-field"
            ><span>Paste the whole sign-in link</span
            ><input v-model="pastedLink" type="text" autocomplete="off" :disabled="busy"
          /></label>
          <button type="button" class="button button--ghost" :disabled="busy || !pastedLink" @click="submitPastedLink">
            Verify link
          </button>
        </div>
      </div>
      <p v-if="errorMessage" class="account-error account-error--inline" role="alert">
        {{ errorMessage }}
      </p>
      <p v-if="pendingAction === 'signout'" class="account-note" role="status">Signing out of this desktop…</p>
      <div class="account-actions">
        <button
          v-if="!needsReauth && !auth && !signOutConfirmation"
          type="button"
          class="button button--danger"
          title="Signs out this desktop and removes its hosted access."
          :disabled="busy || pendingAction !== null || needsReauth"
          @click="act('signout', submitSignOut)"
        >
          <span v-if="pendingAction === 'signout'" class="button-spinner" aria-hidden="true"></span>
          Sign out of this desktop
        </button>
        <button
          v-if="!signOutConfirmation"
          type="button"
          class="button button--ghost"
          :disabled="pendingAction !== null"
          @click="closeSignOut"
        >
          Cancel
        </button>
      </div>
    </div>

    <div v-if="showDelete" class="account-confirm account-confirm--danger">
      <template v-if="acceptedDeletion">
        <h5>Account deletion submitted</h5>
        <p class="account-note" role="status" aria-live="polite">
          The deletion request was accepted.
          {{
            account.state.accountAction?.providerCancellationRequired
              ? "Subscription cancellation is still being processed."
              : "The account and its data are being removed."
          }}
        </p>
      </template>
      <template v-else>
        <h5>Delete this account permanently?</h5>
        <p>
          This closes the account for every device, cancels the subscription and deletes the personal data. It cannot be
          undone. Type <code>DELETE MY ACCOUNT</code> to confirm.
        </p>
        <label v-if="!deleteConfirmation" class="account-field">
          <span>Type DELETE MY ACCOUNT to confirm</span>
          <input v-model="confirmationPhrase" type="text" :disabled="busy || deleteConfirmation" />
        </label>
        <div v-if="needsReauth || deleteConfirmation" class="account-reauth account-reauth--inline">
          <p class="account-note account-note--warn">
            Confirm the link in the email to permanently delete this account automatically.
          </p>
          <p v-if="deleteConfirmation" class="account-note" role="status" aria-live="polite">
            {{
              auth?.phase === "sending"
                ? "Sending confirmation email…"
                : auth?.phase === "verifying"
                  ? "Verifying email and deleting the account…"
                  : `Confirm the link sent to ${auth?.email}; the account will be deleted automatically.`
            }}
          </p>
          <button
            v-if="deleteConfirmation"
            type="button"
            class="button button--ghost"
            :disabled="busy"
            @click="closeDelete"
          >
            Cancel confirmation
          </button>
          <label v-if="!deleteConfirmation && !account.state.ownerEmail" class="account-field">
            <span>Your account email</span>
            <input v-model="email" type="email" autocomplete="username" :disabled="busy" />
          </label>
          <button
            v-if="!deleteConfirmation && !acceptedDeletion"
            type="button"
            class="button button--danger"
            :disabled="
              busy ||
              pendingAction !== null ||
              (!account.state.ownerEmail && !email) ||
              confirmationPhrase !== 'DELETE MY ACCOUNT'
            "
            @click="requestDeleteReauth"
          >
            <span v-if="pendingAction === 'delete-reauth'" class="button-spinner" aria-hidden="true"></span>
            Send confirmation and delete account
          </button>
          <div
            v-if="deleteConfirmation && auth && auth.phase !== 'sending' && auth.phase !== 'verifying'"
            class="account-actions account-action-followup"
          >
            <button
              type="button"
              class="button button--ghost"
              :disabled="busy || resendInSeconds > 0"
              @click="act('resend', () => account.resendSignIn())"
            >
              {{ resendInSeconds > 0 ? `Resend in ${resendInSeconds}s` : "Resend email" }}
            </button>
            <button type="button" class="button button--ghost" :disabled="busy" @click="showPaste = !showPaste">
              {{ showPaste ? "Hide link field" : "Paste email link" }}
            </button>
          </div>
          <div v-if="deleteConfirmation && auth && (showPaste || auth.manualOnly)" class="account-paste">
            <label class="account-field"
              ><span>Paste the whole sign-in link</span
              ><input v-model="pastedLink" type="text" autocomplete="off" :disabled="busy"
            /></label>
            <button
              type="button"
              class="button button--ghost"
              :disabled="busy || !pastedLink"
              @click="submitPastedLink"
            >
              Verify link
            </button>
          </div>
        </div>
        <p v-if="errorMessage" class="account-error account-error--inline" role="alert">
          {{ errorMessage }}
        </p>
        <p v-if="pendingAction === 'delete-account'" class="account-note" role="status">Deleting account…</p>
        <div class="account-actions">
          <button
            v-if="!needsReauth && !auth && !deleteConfirmation"
            type="button"
            class="button button--danger"
            :disabled="busy || pendingAction !== null || confirmationPhrase !== 'DELETE MY ACCOUNT' || needsReauth"
            @click="act('delete-account', submitDelete)"
          >
            <span v-if="pendingAction === 'delete-account'" class="button-spinner" aria-hidden="true"></span>
            Delete account
          </button>
          <button
            v-if="!deleteConfirmation && !acceptedDeletion"
            type="button"
            class="button button--ghost"
            :disabled="pendingAction !== null"
            @click="closeDelete"
          >
            Cancel
          </button>
        </div>
      </template>
    </div>
  </details>
</template>

<style scoped src="./settings-account-tab.css"></style>

<style scoped>
.account-disclosure--danger[open] {
  border-color: color-mix(in srgb, var(--danger, #c0392b) 45%, var(--border, #333));
}
.account-action-choice {
  display: grid;
  gap: 11px;
  padding: 13px;
  border: 1px solid var(--border, #333);
  border-radius: 8px;
  min-width: 0;
}
.account-action-choice > div {
  display: grid;
  gap: 4px;
}
.account-action-choice strong {
  font-size: 13px;
}
.account-action-choice small {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.45;
}
.account-action-choice--delete {
  border-color: color-mix(in srgb, var(--danger, #c0392b) 48%, var(--border, #333));
}
.account-action-followup {
  margin-top: 8px;
}
.account-reauth--inline {
  margin: 12px 0;
}
.account-confirm--danger {
  border-color: var(--danger, #c0392b);
}
</style>
