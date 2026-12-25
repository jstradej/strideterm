<template>
  <div class="dialog ssh-security-dialog" role="dialog" aria-modal="true" aria-labelledby="ssh-security-title">
    <header class="dialog__header"><h2 id="ssh-security-title">SSH connection security</h2></header>
    <main tabindex="0">
      <p v-if="listingSecurity">These details describe the connection used when this SFTP folder was last loaded.</p>
      <SshSecurityDetails :security="sessionId ? ssh.securityBySession.get(sessionId) : listingSecurity" />
    </main>
    <footer class="dialog__footer">
      <button type="button" class="button" @click="app.backDialog()">Close</button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import type { SshConnectionSecurity } from "../../../electron/shared/types/ssh.js";
import { useAppStore } from "../../stores/app.js";
import { useSshStore } from "../../stores/ssh.js";
import SshSecurityDetails from "./SshSecurityDetails.vue";

defineProps<{ sessionId?: string; listingSecurity?: SshConnectionSecurity }>();
const app = useAppStore();
const ssh = useSshStore();
</script>

<style scoped>
.ssh-security-dialog {
  width: min(520px, 100%);
  max-height: 85dvh;
  display: flex;
  flex-direction: column;
}
main {
  min-height: 0;
  overflow-y: auto;
  padding: 0 16px 14px;
}
</style>
