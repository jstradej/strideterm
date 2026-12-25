<template>
  <div class="notification-center__body notification-center__body--connections">
    <section class="connections-section connections-section--phones">
      <header class="connections-section__heading">
        <h3>Phones</h3>
        <button
          v-if="!appStore.isRemoteTransport"
          type="button"
          class="connections-section__settings"
          aria-label="Mobile settings"
          title="Open Remote Access → Mobile"
          @click="openMobileSettings"
        >
          <span aria-hidden="true">⚙</span>
        </button>
      </header>
      <p v-if="appStore.isRemoteTransport" class="connections-section__hint">
        Phone management is available in Remote Access on the desktop app.
      </p>
      <template v-else>
        <p v-if="!appStore.mobileEnabled" class="connections-section__hint">
          Mobile access is turned off. Paired phones remain listed below.
        </p>
        <MobileDeviceList :profiles="mobileProfiles" />
      </template>
    </section>
    <section class="connections-section">
      <header class="connections-section__heading">
        <h3>Telegram</h3>
        <button
          type="button"
          class="connections-section__settings"
          aria-label="Telegram settings"
          title="Open Settings → Telegram to add a new bot, edit existing connections (token, chat ID, forward filter), or remove one."
          @click="openTelegramSettings"
        >
          <span aria-hidden="true">⚙</span>
        </button>
      </header>
      <div
        v-if="telegramConnections.length === 0"
        class="notification-center__empty telegram-empty"
        title="No Telegram bot is wired up yet. Open Settings → Telegram to add one (you'll need a bot token from @BotFather and a chat ID)."
      >
        <p class="telegram-empty__title">No Telegram connections configured.</p>
        <p class="telegram-empty__hint">
          Forward strIDEterm alerts to your phone, and reply to act on them. Setup takes ~1 minute.
        </p>
      </div>
      <div v-else class="telegram-status">
        <div class="telegram-status-list">
          <div
            v-for="conn in telegramConnections"
            :key="conn.id"
            class="telegram-status-item"
            :title="`Telegram connection “${conn.label || conn.chatId}”. Manage in Settings → Telegram.`"
          >
            <div class="telegram-status-item__row">
              <span
                class="telegram-status-item__label"
                :title="
                  conn.label ? `Connection label: ${conn.label}` : 'No label set — using chat ID as the display name.'
                "
                >{{ conn.label || conn.chatId }}</span
              >
              <span
                class="telegram-status-item__chat"
                title="Telegram chat ID this bot posts into. Negative -100… IDs are groups/channels."
                >chat {{ conn.chatId }}</span
              >
              <span
                class="telegram-status-item__badge"
                :class="conn.status === 'configured' ? 'tg-badge--ok' : 'tg-badge--warn'"
                :title="
                  conn.status === 'configured'
                    ? 'Bot token is present in the credential store; long-polling is active.'
                    : 'No bot token found for this connection — saved settings exist, but the token reference is missing. Re-save the connection to fix.'
                "
                >{{ conn.status === "configured" ? "connected" : conn.status }}</span
              >
            </div>
            <div class="telegram-status-item__meta">
              <span
                v-if="conn.pollSeconds"
                class="telegram-status-item__chip"
                :title="`The bot polls Telegram for new messages every ${conn.pollSeconds}s.`"
                >poll {{ conn.pollSeconds }}s</span
              >
              <span class="telegram-status-item__chip" :title="forwardKindsTooltip(conn.forwardKinds)">{{
                forwardKindsLabel(conn.forwardKinds)
              }}</span>
            </div>
          </div>
        </div>
        <div class="telegram-status__hint">
          Send <code>/help</code> to your bot for the available commands, or <code>/menu</code> for an interactive hub.
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useAppStore } from "../../stores/app.js";
import MobileDeviceList from "../mobile/MobileDeviceList.vue";

const appStore = useAppStore();

// Telegram connection statuses from live snapshot
interface TelegramConnectionView {
  id: string;
  label: string;
  chatId: string;
  status: string;
  pollSeconds?: number;
  forwardKinds?: string[];
}
const telegramConnections = computed<TelegramConnectionView[]>(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((appStore.payload as any)?.telegram?.connections || []) as TelegramConnectionView[];
});
const mobileProfiles = computed(() =>
  (appStore.payload?.appState?.profiles || []).map((profile) => ({
    id: profile.id,
    name: profile.name,
    color: profile.color,
  })),
);

// Friendly label for the forward filter chip. An empty `forwardKinds`
// array means "forward everything" — surface that explicitly so users
// don't think the chip is broken.
function forwardKindsLabel(kinds: string[] | undefined): string {
  if (!kinds || kinds.length === 0) return "standard alerts";
  if (kinds.includes("*")) return kinds.includes("automation") ? "all alerts + automation" : "all alerts";
  if (kinds.length <= 3) return kinds.join(", ");
  return `${kinds.slice(0, 2).join(", ")} +${kinds.length - 2}`;
}

function forwardKindsTooltip(kinds: string[] | undefined): string {
  if (!kinds || kinds.length === 0) {
    return "Standard alert kinds are forwarded to this chat. Automation runs require an explicit opt-in.";
  }
  if (kinds.includes("*"))
    return kinds.includes("automation")
      ? "All alert kinds, including automation runs, are forwarded to this chat."
      : "Standard alert kinds are forwarded to this chat.";
  return `Forwarding only: ${kinds.join(", ")}. Other alert kinds are filtered out for this chat.`;
}

function openTelegramSettings(): void {
  appStore.openSettingsDialog({ initialTab: "telegram" });
}
function openMobileSettings(): void {
  appStore.openRemoteAccessDialog({ mode: "mobile", mobileView: "phones" });
}
</script>
