<template>
  <button
    type="button"
    class="notification-bell"
    :class="{ 'notification-bell--has-unread': pendingCount > 0 }"
    data-role="notification-bell"
    :title="bellLabel"
    :aria-label="bellLabel"
    :aria-expanded="notifStore.pinned ? undefined : notifStore.panelOpen"
    :aria-controls="notifStore.pinned || notifStore.panelOpen ? 'notification-center' : undefined"
    @click="notifStore.panelOpen ? notifStore.closePanel() : notifStore.openPanelOnTab('alerts')"
  >
    <span v-heartbeat="bursting && pendingCount > 0" class="notification-bell__icon">🔔</span>
    <span class="notification-bell__badge" :class="{ 'notification-bell__badge--visible': pendingCount > 0 }">{{
      pendingCount > 0 ? (pendingCount > 9 ? "9+" : pendingCount) : ""
    }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useNotificationStore } from "../../stores/notifications.js";
import { useNotificationInbox } from "../../composables/useNotificationInbox.js";
import { useAttentionBurst } from "../../composables/useAttentionBurst.js";
import { vHeartbeat } from "../../app/heartbeat-directive.js";

const notifStore = useNotificationStore();
const { attentionSessions, reviewSessions } = useNotificationInbox();
const attentionCount = computed(() => attentionSessions.value.length);
const reviewCount = computed(() => reviewSessions.value.length);
const pendingCount = computed(() => attentionCount.value + reviewCount.value);
const bellLabel = computed(() => {
  const action = notifStore.panelOpen ? "Close notifications" : "Open Alerts";
  const status = attentionCount.value
    ? `${attentionCount.value} ${attentionCount.value === 1 ? "thread needs" : "threads need"} your attention`
    : "Nothing needs your attention";
  const results = reviewCount.value
    ? ` ${reviewCount.value} ${reviewCount.value === 1 ? "result" : "results"} ready to review.`
    : "";
  return `${action}. ${status}.${results}`;
});
const { bursting } = useAttentionBurst(pendingCount);
</script>
