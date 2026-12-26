<template>
  <div class="ssh-security">
    <p v-if="!security">No connection details are available for this SSH session.</p>
    <template v-else>
      <p class="ssh-security__client">
        {{
          security.mode === "ssh2" ? "Built-in SSH" : security.mode === "wsl" ? "SSH in WSL" : "SSH on this computer"
        }}
      </p>
      <p v-if="security.requireHybridKex">
        Required key exchange · <code>{{ REQUIRED_HYBRID_KEX }}</code>
      </p>
      <p v-if="security.requireMlDsa">
        Required host and user signatures · <code>{{ ML_DSA_ALGORITHMS[0] }}</code>
      </p>
      <p v-if="security.mode !== 'ssh2'">
        OpenSSH checks the server key according to its settings and does not report negotiated algorithms to strIDEterm.
        {{
          security.requireMlDsa || security.requireHybridKex
            ? "The options above show what strIDEterm requested."
            : "OpenSSH chooses the algorithms."
        }}
      </p>
      <section v-for="(hop, index) in security.hops" :key="index">
        <h3>{{ index === (security.hops?.length ?? 0) - 1 ? "Destination" : "Jump host " + (index + 1) }}</h3>
        <p :class="{ 'ssh-security__warning': hop.kex !== REQUIRED_HYBRID_KEX }">
          {{ hop.kex === REQUIRED_HYBRID_KEX ? "Hybrid key exchange · ML-KEM + X25519" : "Classical key exchange" }}
        </p>
        <dl>
          <dt>Key exchange</dt>
          <dd>{{ hop.kex }}</dd>
          <dt>Host key algorithm</dt>
          <dd>{{ hop.hostKey }}</dd>
          <dt>Server identity</dt>
          <dd>{{ verificationLabels[hop.verification] }}</dd>
          <template v-if="hop.fingerprint"
            ><dt>Fingerprint</dt>
            <dd>{{ hop.fingerprint }}</dd></template
          >
          <dt>Outgoing cipher</dt>
          <dd>{{ hop.outboundCipher }}</dd>
          <dt>Incoming cipher</dt>
          <dd>{{ hop.inboundCipher }}</dd>
        </dl>
      </section>
      <p class="ssh-security__note">
        These details cover the connection from the computer running strIDEterm to the SSH server. Hybrid key exchange
        alone does not verify the server’s identity.
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ML_DSA_ALGORITHMS, REQUIRED_HYBRID_KEX } from "../../../electron/shared/ssh-connection.js";
import type { SshConnectionSecurity } from "../../../electron/shared/types/ssh.js";

defineProps<{ security?: SshConnectionSecurity }>();
const verificationLabels = {
  known: "Matched a saved key",
  "first-use": "Automatically accepted on first use",
  approved: "Approved at the verification prompt",
  unknown: "Not reported",
};
</script>

<style scoped>
.ssh-security {
  font-size: 13px;
  overflow-wrap: anywhere;
}
.ssh-security p {
  margin: 6px 0;
}
.ssh-security__client,
.ssh-security__note,
dt {
  color: var(--muted);
}
.ssh-security__warning {
  color: var(--warning, #fbbf24);
}
section {
  padding: 12px 0;
  border-top: 1px solid var(--border);
}
h3 {
  font-size: 14px;
  margin: 0;
}
dl {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
  gap: 6px 12px;
  margin: 10px 0 0;
}
dd {
  font-family: var(--font-mono, monospace);
  margin: 0;
}
</style>
