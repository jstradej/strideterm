<template>
  <div v-if="ui" ref="connectionListRef" class="connection-list">
    <article
      v-for="conn in connections"
      :key="conn.id"
      :data-connection-id="conn.id"
      :class="[
        'connection-card',
        conn.status === 'ok' && 'connection-card--ok',
        conn.status === 'error' && 'connection-card--error',
        highlightedConnectionId === conn.id && 'connection-card--focus',
      ]"
      :style="
        ui?.connectionDetails === 'gitlab'
          ? `border-left:3px solid ${conn.status === 'ok' ? ui.accent : conn.status === 'error' ? 'var(--danger)' : 'var(--muted)'};`
          : undefined
      "
    >
      <div class="connection-card__head">
        <h4 class="connection-card__name">
          <span
            v-if="conn.status === 'error'"
            class="connection-card__alert"
            title="This connection has an error — see the details below."
            >❗</span
          >{{ conn.label }}
        </h4>
        <span :class="['workspace-chip', conn.status !== 'ok' && 'workspace-chip--alert']">{{
          conn.status === "ok" ? "Connected" : conn.status || "idle"
        }}</span>
        <div v-if="canEditConnections" class="connection-card__actions">
          <button
            type="button"
            class="button button--ghost button--small"
            :title="ui.editConnectionTitle"
            @click="openConnectionDialog(conn.id)"
          >
            Edit
          </button>
          <button
            type="button"
            :class="[
              'button',
              'button--ghost',
              'button--small',
              'danger',
              busyAction === `delete-${conn.id}` && 'button--busy',
            ]"
            :disabled="!!busyAction"
            :title="ui.deleteConnectionTitle"
            @click="handleDeleteConnection(conn.id)"
          >
            Delete
          </button>
        </div>
      </div>
      <p class="connection-card__meta">{{ connectionMeta(conn) }}</p>
      <dl
        v-if="ui?.connectionDetails === 'gitlab'"
        class="azure-connection-facts"
        data-testid="gitlab-connection-facts"
      >
        <div v-if="conn.server?.version">
          <dt>Server</dt>
          <dd>
            GitLab {{ conn.server.version
            }}{{ conn.server.enterprise ? " (Enterprise)" : conn.server.enterprise === false ? " (Community)" : "" }}
          </dd>
        </div>
        <div v-if="conn.token">
          <dt>Token scopes</dt>
          <dd>
            {{
              conn.token.scopes?.length
                ? conn.token.scopes.join(", ")
                : conn.token.granular
                  ? "granular permissions"
                  : "not reported"
            }}
          </dd>
        </div>
        <div v-if="conn.token">
          <dt>Token expires</dt>
          <dd>{{ tokenExpiryText(conn.token.expiresAt) }}</dd>
        </div>
        <div v-if="conn.isBot">
          <dt>Account</dt>
          <dd>project / group access token (bot user)</dd>
        </div>
      </dl>
      <ul
        v-if="ui?.connectionDetails === 'gitlab' && connectionWarnings(conn).length"
        class="azure-connection-warnings"
        role="list"
      >
        <li v-for="warning in connectionWarnings(conn)" :key="warning">⚠ {{ warning }}</li>
      </ul>
      <p
        v-if="ui?.hasGroupMembership && conn.groupMembership?.status === 'ok'"
        class="connection-card__meta connection-card__meta--small"
      >
        Reviewer groups: {{ conn.groupMembership.count }} recognised
      </p>
      <p
        v-else-if="ui?.hasGroupMembership && conn.groupMembership?.status === 'error'"
        class="connection-card__meta connection-card__meta--small connection-card__meta--danger"
      >
        Reviewer groups not recognised: {{ conn.groupMembership.error }}
      </p>
      <div v-if="conn.lastError" class="connection-error" :title="conn.lastError">
        <strong>Error:</strong>
        {{ connectionErrorText(conn) }}
      </div>
      <p
        :class="['connection-card__sync', connectionSync(conn).failed && 'connection-card__sync--failed']"
        :title="connectionSync(conn).title"
      >
        {{ connectionSync(conn).text }}
      </p>
    </article>
  </div>
</template>

<script setup lang="ts">
import { useInboxContext } from "./inbox-context.js";

const {
  connections,
  highlightedConnectionId,
  ui,
  canEditConnections,
  openConnectionDialog,
  busyAction,
  handleDeleteConnection,
  connectionMeta,
  tokenExpiryText,
  connectionWarnings,
  connectionErrorText,
  connectionSync,
  connectionListRef,
} = useInboxContext();
</script>

<style scoped src="./inbox-pane.css"></style>
