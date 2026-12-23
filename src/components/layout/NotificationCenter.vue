<template>
  <Transition name="notif-panel">
    <aside
      v-if="notifStore.pinned || notifStore.panelOpen"
      id="notification-center"
      ref="panelRef"
      class="notification-center"
      aria-label="Notifications"
      :class="{
        'notification-center--pinned': notifStore.pinned,
        'notification-center--paired-usage': isPairedUsage,
      }"
      tabindex="0"
      @click.stop
      @keydown="onKeydown"
      @pointermove="onPointerInteract"
      @pointerdown="onPointerInteract"
    >
      <div
        v-if="notifStore.pinned"
        class="notif-dock-resize-handle"
        data-role="notif-dock-resize-handle"
        title="Drag to resize · double-click to reset"
      ></div>
      <header class="notification-center__header">
        <div class="notification-center__tabs">
          <button
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'alerts' }"
            title="Alerts — pending requests, results and activity for this profile."
            @click="activeTab = 'alerts'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true">🔔</span>
            <span class="notification-center__tab-label">Alerts</span>
            <span
              v-if="decisionQueue.length > 0"
              class="notification-center__title-badge"
              :title="`Pending requests and results: ${decisionQueue.length}`"
              >{{ decisionQueue.length > 99 ? "99+" : decisionQueue.length }}</span
            >
          </button>
          <button
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'attachments' }"
            title="Attachments — files shared by every tab in the active workspace."
            @click="activeTab = 'attachments'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true"><Paperclip :size="15" /></span>
            <span class="notification-center__tab-label">Attachments</span>
          </button>
          <button
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'telegram' }"
            title="Telegram and paired phone connections, including access and session status."
            @click="activeTab = 'telegram'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true"><Smartphone :size="15" /></span>
            <span class="notification-center__tab-label">Connections</span>
          </button>
          <button
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'agents' }"
            title="Agents — every agent currently working in this profile, with how long it has been running. Click a row to open it."
            @click="activeTab = 'agents'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true"><Bot :size="15" /></span>
            <span class="notification-center__tab-label">Agents</span>
            <span
              v-if="runningAgents.length > 0"
              class="notification-center__title-badge"
              :title="`${runningAgents.length} agents running`"
              >{{ runningAgents.length }}</span
            >
          </button>
          <button
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'automations' }"
            aria-label="Automations"
            :title="automationTabTitle"
            @click="activeTab = 'automations'"
          >
            <span
              class="notification-center__tab-icon notification-center__automation-icon"
              :class="automationIconClass"
              aria-hidden="true"
              ><Cog :size="15"
            /></span>
            <span class="notification-center__tab-label">Automations</span>
            <span
              v-if="appStore.payload?.automations?.paused"
              class="notification-center__title-badge"
              title="All automations are paused"
              aria-label="All automations are paused"
              >Ⅱ</span
            >
            <span
              v-if="automationActivity.unseenCount > 0"
              :key="automationActivity.unseenCount"
              class="notification-center__title-badge notification-center__automation-badge"
              :class="{ 'notification-center__automation-badge--failed': automationActivity.unseenFailedCount > 0 }"
              :aria-label="automationUnseenLabel"
              >{{ automationUnseenBadge }}</span
            >
          </button>
          <button
            v-if="showApprovals"
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'approvals' }"
            title="Approvals — the permission prompts strIDEterm answered for you in this profile, newest first. Click a row for the full command."
            @click="activeTab = 'approvals'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true"><ShieldCheck :size="15" /></span>
            <span class="notification-center__tab-label">Approvals</span>
          </button>
          <button
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'performance' }"
            :title="performanceTabTitle"
            @click="activeTab = 'performance'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true"><Activity :size="15" /></span>
            <span class="notification-center__tab-label">Performance</span>
          </button>
          <button
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'notes' }"
            aria-label="Notes"
            title="Notes — for the active tab, the selected workspace, and notes shared by all workspaces in this profile."
            @click="activeTab = 'notes'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true"><NotebookPen :size="15" /></span>
            <span class="notification-center__tab-label">Notes</span>
          </button>
          <button
            v-if="showUsageTab"
            type="button"
            class="notification-center__tab"
            :class="{ 'notification-center__tab--active': activeTab === 'usage' }"
            aria-label="Usage"
            title="Account limits, usage pace, and time to reset"
            @click="activeTab = 'usage'"
          >
            <span class="notification-center__tab-icon" aria-hidden="true"><Gauge :size="15" /></span>
            <span class="notification-center__tab-label">Usage</span>
          </button>
        </div>
        <!-- Very-narrow fallback: below the icon-tab threshold even the icons
             crowd the action buttons, so the tab bar collapses into this
             dropdown (CSS toggles which of the two is displayed). -->
        <div ref="tabMenuRef" class="notification-center__tabmenu">
          <button
            type="button"
            class="notification-center__tabmenu-toggle"
            :class="{ 'notification-center__tabmenu-toggle--open': tabMenuOpen }"
            :aria-expanded="tabMenuOpen ? 'true' : 'false'"
            aria-haspopup="menu"
            title="Switch section"
            @click="tabMenuOpen = !tabMenuOpen"
          >
            <span class="notification-center__tabmenu-hamburger" aria-hidden="true">☰</span>
            <span class="notification-center__tabmenu-current">{{ activeTabLabel }}</span>
            <span
              v-if="activeTab === 'alerts' && decisionQueue.length > 0"
              class="notification-center__title-badge"
              :title="`Pending requests and results: ${decisionQueue.length}`"
              >{{ decisionQueue.length > 99 ? "99+" : decisionQueue.length }}</span
            >
            <span
              v-else-if="activeTab === 'agents' && runningAgents.length > 0"
              class="notification-center__title-badge"
              :title="`${runningAgents.length} agents running`"
              >{{ runningAgents.length }}</span
            >
            <span v-else-if="activeTab === 'automations'" class="notification-center__automation-extras">
              <span
                v-if="automationLive"
                class="notification-center__automation-icon"
                :class="automationIconClass"
                aria-hidden="true"
                ><Cog :size="15"
              /></span>
              <span
                v-if="appStore.payload?.automations?.paused"
                class="notification-center__title-badge"
                title="All automations are paused"
                >Ⅱ</span
              >
              <span
                v-if="automationActivity.unseenCount > 0"
                class="notification-center__title-badge notification-center__automation-badge"
                :class="{ 'notification-center__automation-badge--failed': automationActivity.unseenFailedCount > 0 }"
                :title="automationUnseenLabel"
                >{{ automationUnseenBadge }}</span
              >
            </span>
          </button>
          <div v-if="tabMenuOpen" class="notification-center__tabmenu-list" role="menu">
            <button
              v-for="t in menuTabs"
              :key="t.id"
              type="button"
              role="menuitem"
              class="notification-center__tabmenu-item"
              :class="{ 'notification-center__tabmenu-item--active': activeTab === t.id }"
              @click="selectTab(t.id)"
            >
              <span class="notification-center__tabmenu-name">
                <span class="notification-center__tabmenu-icon" aria-hidden="true">
                  <component :is="t.icon" v-if="t.icon" :size="15" />
                  <template v-else>🔔</template>
                </span>
                {{ t.label }}
              </span>
              <span v-if="t.id === 'alerts' && decisionQueue.length > 0" class="notification-center__title-badge">{{
                decisionQueue.length > 99 ? "99+" : decisionQueue.length
              }}</span>
              <span
                v-else-if="t.id === 'agents' && runningAgents.length > 0"
                class="notification-center__title-badge"
                >{{ runningAgents.length }}</span
              >
              <span v-else-if="t.id === 'automations'" class="notification-center__automation-extras">
                <span
                  v-if="automationLive"
                  class="notification-center__automation-icon"
                  :class="automationIconClass"
                  aria-hidden="true"
                  ><Cog :size="15"
                /></span>
                <span
                  v-if="appStore.payload?.automations?.paused"
                  class="notification-center__title-badge"
                  title="All automations are paused"
                  >Ⅱ</span
                >
                <span
                  v-if="automationActivity.unseenCount > 0"
                  class="notification-center__title-badge notification-center__automation-badge"
                  :class="{ 'notification-center__automation-badge--failed': automationActivity.unseenFailedCount > 0 }"
                  :title="automationUnseenLabel"
                  >{{ automationUnseenBadge }}</span
                >
              </span>
            </button>
          </div>
        </div>
        <div class="notification-center__actions">
          <button
            v-if="activeTab === 'notes'"
            type="button"
            class="notification-center__tab notification-center__tab--compact-back"
            :aria-label="`Back to ${tabBeforeNotesLabel}`"
            :title="`Back to ${tabBeforeNotesLabel}`"
            @click="selectTab(tabBeforeNotes)"
          >
            <span aria-hidden="true">←</span>
            <span>{{ tabBeforeNotesLabel }}</span>
            <span
              v-if="tabBeforeNotes === 'alerts' && decisionQueue.length > 0"
              class="notification-center__title-badge"
              :title="`Pending requests and results: ${decisionQueue.length}`"
              >{{ decisionQueue.length > 99 ? "99+" : decisionQueue.length }}</span
            >
          </button>
          <button
            v-if="activeTab !== 'notes'"
            type="button"
            class="notification-center__tab notification-center__tab--compact-notes"
            aria-label="Notes"
            title="Notes — for the active tab, the selected workspace, and notes shared by all workspaces in this profile."
            @click="selectTab('notes')"
          >
            <span class="notification-center__tab-icon" aria-hidden="true">
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M8 2v4M12 2v4M16 2v4" />
                <rect x="4" y="4" width="16" height="18" rx="2" />
                <path d="M8 10h6M8 14h8M8 18h5" />
              </svg>
            </span>
          </button>
          <button
            v-if="activeTab === 'alerts'"
            type="button"
            class="notification-center__action notification-center__action--toggle"
            :class="{ 'notification-center__action--on': showAlertNotes }"
            aria-label="Show notes under alerts"
            :title="
              showAlertNotes
                ? 'Notes under alerts: on — click to hide them'
                : 'Notes under alerts: off — click to show them'
            "
            :aria-pressed="showAlertNotes"
            @click="toggleAlertNotes"
          >
            <!-- Lucide "panel-bottom" (ISC): a pane docked under the list, unlike the Notes tab's notepad. -->
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <path d="M3 15h18" />
            </svg>
          </button>
          <button
            v-if="activeTab === 'alerts' && activitySessions.length > 0"
            type="button"
            class="notification-center__action notification-center__action--danger"
            title="Clear activity for this profile. Pending requests, reminders and results to review are kept."
            @click="clearActivityInProfile"
          >
            <span class="notification-center__action-icon" aria-hidden="true">
              <!-- Lucide "trash-2" (ISC): an outline that follows the button colour, unlike the 🗑 emoji. -->
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <path d="M10 11v6M14 11v6" />
              </svg>
            </span>
            <span class="notification-center__action-label">Clear activity</span>
          </button>
          <button
            v-if="!isMobileViewport"
            type="button"
            class="notification-center__pin"
            :class="{ 'notification-center__pin--active': notifStore.pinned }"
            :title="
              notifStore.pinned
                ? 'Unpin and close the notification panel.'
                : 'Pin the notification panel to the right of the workspace so it stays open while you work; clicking outside no longer dismisses it.'
            "
            @click="notifStore.togglePin()"
          >
            {{ notifStore.pinned ? "📌" : "📍" }}
          </button>
          <button
            v-if="!notifStore.pinned"
            type="button"
            class="notification-center__close"
            title="Close Alerts (Esc)"
            @click="notifStore.closePanel()"
          >
            &times;
          </button>
        </div>
      </header>

      <Transition name="notif-pill">
        <button
          v-if="activeTab === 'alerts' && unseenCount > 0"
          type="button"
          class="notification-center__new-pill"
          title="Scroll the list back to the top to reveal the latest unseen notifications and clear the new-counter pill."
          @click="scrollToTopAndClear"
        >
          ↑ {{ unseenCount }} new
        </button>
      </Transition>

      <!-- Connections tab -->
      <div v-if="activeTab === 'telegram'" class="notification-center__body notification-center__body--connections">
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
                      conn.label
                        ? `Connection label: ${conn.label}`
                        : 'No label set — using chat ID as the display name.'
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
              Send <code>/help</code> to your bot for the available commands, or <code>/menu</code> for an interactive
              hub.
            </div>
          </div>
        </section>
      </div>

      <div v-if="activeTab === 'attachments'" class="notification-center__body notification-center__body--attachments">
        <WorkspaceAttachments
          v-if="activeWorkspaceId"
          :workspace-id="activeWorkspaceId"
          :workspace-root="activeWorkspaceRoot"
          :unavailable-reason="activeWorkspaceAttachmentsReason"
          :workspace-name="activeWorkspaceName"
          :profile-id="activeProfileId || 'default'"
          :copy-targets="attachmentCopyTargets"
          open-by-default
          panel
        />
        <div v-else class="notification-center__empty">No active workspace.</div>
      </div>

      <div v-if="activeTab === 'alerts'" ref="bodyRef" class="notification-center__body" @scroll="onBodyScroll">
        <div class="notification-center__list">
          <section
            v-for="group in timelineSections"
            :key="group.id"
            class="notification-inbox__section"
            :class="`notification-inbox__section--${group.id}`"
            :aria-labelledby="`notification-inbox-${group.id}-heading`"
          >
            <header class="notification-inbox__heading">
              <h3 :id="`notification-inbox-${group.id}-heading`">{{ group.label }}</h3>
              <span v-if="group.id === 'attention' && group.count > 0" class="notification-center__title-badge">{{
                group.count
              }}</span>
              <span
                v-else-if="group.id === 'attention' || group.count > 0"
                class="notification-inbox__count"
                :class="{ 'notification-inbox__count--review': group.id === 'review' }"
                >{{ group.count }}</span
              >
              <button
                v-if="group.id === 'attention' && decisionQueue.length > 1"
                type="button"
                class="notification-inbox__disclosure notification-inbox__queue-controls"
                data-testid="notification-next"
                title="Select the next request or result. Shortcut: ↓"
                :disabled="!nextQueueItem"
                @click="nextQueueItem && focusNotification(nextQueueItem.id)"
              >
                Next <span aria-hidden="true">↓</span>
              </button>
              <button
                v-if="group.id === 'snoozed' && snoozedSessions.length > 0"
                type="button"
                class="notification-inbox__disclosure"
                :aria-expanded="showSnoozed"
                aria-controls="notification-snoozed-items"
                @click="showSnoozed = !showSnoozed"
              >
                <span>{{ showSnoozed ? "Hide" : "Show" }} snoozed</span>
                <ChevronRight class="notification-inbox__chevron" :size="12" :stroke-width="2.4" aria-hidden="true" />
              </button>
              <button
                v-else-if="group.id === 'activity' && activitySessions.length > 0"
                type="button"
                class="notification-inbox__disclosure"
                :aria-expanded="showActivity"
                aria-controls="notification-activity-items"
                @click="showActivity = !showActivity"
              >
                <span>{{ showActivity ? "Hide" : "Show" }} activity</span>
                <ChevronRight class="notification-inbox__chevron" :size="12" :stroke-width="2.4" aria-hidden="true" />
              </button>
            </header>
            <p v-if="group.empty" class="notification-inbox__empty">
              {{ group.id === "attention" ? "Nothing needs your attention." : "No recent activity." }}
            </p>
            <div
              v-if="group.rows.length > 0"
              v-show="
                group.id === 'attention' ||
                group.id === 'review' ||
                (group.id === 'snoozed' ? showSnoozed : showActivity)
              "
              :id="group.id === 'attention' ? undefined : `notification-${group.id}-items`"
              :role="group.id === 'attention' ? undefined : 'region'"
              :aria-label="
                group.id === 'snoozed'
                  ? 'Snoozed reminders'
                  : group.id === 'activity'
                    ? 'Activity history'
                    : group.id === 'review'
                      ? 'Results to review'
                      : undefined
              "
            >
              <template v-for="row in group.rows" :key="row.key">
                <div v-if="row.kind === 'separator'" class="notif-day-separator">
                  <span class="notif-day-separator__line"></span>
                  <span class="notif-day-separator__label">{{ row.label }}</span>
                  <span class="notif-day-separator__line"></span>
                </div>
                <article
                  v-else-if="row.kind === 'snoozed'"
                  class="notification-snoozed-item"
                  :class="{
                    'notification-item--selected':
                      keyboardActive && displayedSessions[selectedIndex]?.id === row.session.id,
                  }"
                  :data-notification-session="row.session.id"
                  tabindex="-1"
                  :aria-label="`${snoozedHeadline(row.session)}. ${snoozedSource(row.session)}. ${snoozedState(row.session)}. Reminder ${relativeReminderTime(row.session.snoozedUntil)} at ${localReminderTime(row.session.snoozedUntil)}.`"
                  @focusin="selectNotification(row.session.id)"
                >
                  <div class="notification-snoozed-item__content">
                    <strong class="notification-snoozed-item__title">{{ snoozedHeadline(row.session) }}</strong>
                    <span class="notification-snoozed-item__source">{{ snoozedSource(row.session) }}</span>
                    <span class="notification-snoozed-item__state">{{ snoozedState(row.session) }}</span>
                    <time
                      class="notification-snoozed-item__reminder"
                      :datetime="new Date(row.session.snoozedUntil).toISOString()"
                      :aria-label="`Reminder at ${localReminderTime(row.session.snoozedUntil)}`"
                    >
                      Reminder {{ relativeReminderTime(row.session.snoozedUntil) }} ·
                      {{ localReminderTime(row.session.snoozedUntil) }}
                    </time>
                  </div>
                  <button
                    type="button"
                    class="quick-action notification-snoozed-item__restore"
                    @click="restoreSnoozed(row.session.id)"
                  >
                    Bring back
                  </button>
                </article>
                <div
                  v-else
                  class="notification-item"
                  tabindex="-1"
                  role="group"
                  :aria-label="
                    [pullRequestText(row.session)?.event || sessionHeadline(row.session), sessionContext(row.session)]
                      .filter(Boolean)
                      .join(' · ')
                  "
                  :data-notification-session="row.session.id"
                  :class="[itemClass(row.session), { 'notification-item--completed-result': row.completionLabel }]"
                  @focusin="selectNotification(row.session.id)"
                  @click="onClickSession(row.session)"
                  @pointermove="clearFlash(row.session.id)"
                >
                  <div class="notification-item__icon" :title="row.completionLabel">
                    <svg
                      v-if="isPullRequestNotification(row.session)"
                      class="notification-item__pr-icon"
                      viewBox="0 0 16 16"
                      role="img"
                      :aria-label="`${providerLabel(row.session)} ${providerPrNoun(row.session)}`"
                    >
                      <path
                        fill="currentColor"
                        d="M4.5 3.25a1.75 1.75 0 1 0-1 1.67v6.16a1.75 1.75 0 1 0 1.5 0V6.25h4.25a2.75 2.75 0 0 0 2.75-2.75v-.58a1.75 1.75 0 1 0-1.5 0v.58c0 .69-.56 1.25-1.25 1.25H5V4.92c.6-.25 1-.85 1-1.67Zm-.5 0a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm8.5-1a.75.75 0 1 1 0 1.5.75.75 0 0 1 0-1.5ZM4.25 12.75a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Z"
                      />
                    </svg>
                    <CircleCheck
                      v-else-if="row.completionLabel"
                      class="notification-item__success-icon"
                      :size="16"
                      :stroke-width="1.7"
                      role="img"
                      :aria-label="row.completionLabel"
                    />
                    <component
                      :is="sessionIcon(row.session)"
                      v-else
                      :size="16"
                      :stroke-width="1.7"
                      aria-hidden="true"
                    />
                  </div>
                  <div class="notification-item__content">
                    <div class="notification-item__head">
                      <strong
                        class="notification-item__title"
                        :class="{ 'notification-item__title--event': pullRequestText(row.session) }"
                      >
                        <span v-if="flashingIds.has(row.session.id)" class="notification-item__new-pill">NEW</span>
                        {{ pullRequestText(row.session)?.event || sessionHeadline(row.session) }}
                      </strong>
                      <span class="notification-item__meta">
                        <span
                          v-if="typeof row.session.meta?.exitCode === 'number' && row.session.meta.exitCode !== 0"
                          class="notification-item__failure"
                          >Failed · exit {{ row.session.meta.exitCode }}</span
                        >
                        <span
                          v-if="pullRequestDraftState(row.session)"
                          class="notification-item__pr-state"
                          :class="`notification-item__pr-state--${pullRequestDraftState(row.session)}`"
                          :aria-label="`${pullRequestDraftState(row.session) === 'draft' ? 'Draft' : 'Ready'} ${providerPrNoun(row.session)}`"
                          >{{ pullRequestDraftState(row.session) === "draft" ? "Draft" : "Ready" }}</span
                        >
                        <span
                          v-if="sessionProfileLabel(row.session)"
                          class="notification-item__profile-label"
                          :title="`Profile: ${sessionProfileLabel(row.session)}`"
                          >{{ sessionProfileLabel(row.session) }}</span
                        >
                        <span
                          v-if="row.session.events && row.session.events.length > 1"
                          class="notification-item__count"
                          :title="`${row.session.events.length} events on this session`"
                          >·{{ row.session.events.length }}×</span
                        >
                        <time class="notification-item__time" :title="row.session.latestAt">
                          {{ relativeTime(row.session.latestAt) }}
                        </time>
                      </span>
                    </div>
                    <p v-if="sessionContext(row.session)" class="notification-item__context">
                      {{ sessionContext(row.session) }}
                    </p>
                    <details
                      v-if="taskResultState(row.session)"
                      class="notification-item__details notification-item__task-result"
                      @toggle="onTaskResultToggle($event, row.session)"
                      @click.stop
                      @keydown.stop
                    >
                      <summary>Task result details</summary>
                      <p><strong>Assignment</strong></p>
                      <p class="notification-item__body">{{ taskResultState(row.session)?.description }}</p>
                      <p><strong>Result</strong></p>
                      <p class="notification-item__body">{{ sessionBody(row.session) || sessionHeadline(row.session) }}</p>
                      <p v-if="taskResultDiff(row.session)?.error" role="alert">{{ taskResultDiff(row.session)?.error }}</p>
                      <template v-else-if="taskResultDiff(row.session)">
                        <p v-if="taskResultIsStale(row.session)" class="notification-item__stale" role="status">
                          The workspace has changed since this task was verified. Review the current changes before integrating.
                        </p>
                        <h4>Changed files</h4>
                        <ul v-if="taskResultDiff(row.session)?.files.length">
                          <li v-for="file in taskResultDiff(row.session)?.files" :key="file.path">{{ file.status }} · {{ file.path }}</li>
                        </ul>
                        <p v-else>No changed files.</p>
                        <details v-if="taskResultDiff(row.session)?.diff" class="notification-item__details">
                          <summary>Show diff{{ taskResultDiff(row.session)?.truncated ? ' (truncated)' : '' }}</summary>
                          <pre class="notification-item__task-diff">{{ taskResultDiff(row.session)?.diff }}</pre>
                        </details>
                      </template>
                      <div class="notification-item__quick-actions">
                        <button type="button" class="quick-action" @click.stop="jump(row.session)">Continue working</button>
                        <button type="button" class="quick-action" @click.stop="openTaskWorktrees(row.session)">Open Worktrees</button>
                        <button
                          type="button"
                          class="quick-action quick-action--reviewed"
                          data-testid="task-result-mark-reviewed"
                          @click.stop="notifStore.reviewResult(row.session.viewId, row.session.events[0].id)"
                        >Mark reviewed</button>
                      </div>
                    </details>
                    <template v-if="pullRequestText(row.session)">
                      <p class="notification-item__pr-title" :title="pullRequestText(row.session)?.prTitle">
                        {{ pullRequestText(row.session)?.prTitle }}
                      </p>
                      <p
                        v-if="pullRequestText(row.session)?.detail"
                        class="notification-item__body"
                        :title="pullRequestText(row.session)?.detail"
                      >
                        {{ pullRequestText(row.session)?.detail }}
                      </p>
                    </template>
                    <SandboxRequestList
                      v-else-if="row.session.category === 'sandbox'"
                      :workspace-id="row.session.workspaceId"
                      :fallback="sessionBody(row.session)"
                    />
                    <ReviewTrustActions
                      v-else-if="row.session.category === 'review-trust'"
                      :view-id="row.session.viewId"
                      :fallback="sessionBody(row.session)"
                      @open="openReviewTrustTerminal(row.session)"
                    />
                    <div v-else-if="hasLongTerminalPrompt(row.session)" class="notification-item__prompt">
                      <p class="notification-item__body notification-item__prompt-preview">
                        {{ sessionBody(row.session) }}
                      </p>
                      <details class="notification-item__details" @click.stop>
                        <summary>Full prompt</summary>
                        <p>{{ sessionBody(row.session) }}</p>
                      </details>
                    </div>
                    <p
                      v-else-if="row.session.meta?.companionQuestion && row.session.state === 'waiting'"
                      class="notification-item__body notification-item__body--request"
                      data-testid="notification-companion-question"
                    >
                      {{ row.session.meta.companionQuestion }}
                    </p>
                    <p
                      v-else-if="sessionBody(row.session) && sessionBody(row.session) !== sessionHeadline(row.session)"
                      class="notification-item__body"
                      :class="{ 'notification-item__body--request': isPendingNotificationQuestion(row.session) }"
                      :title="sessionBody(row.session)"
                    >
                      {{ sessionBody(row.session) }}
                    </p>
                    <a
                      v-if="jiraNotificationUrl(row.session)"
                      class="quick-action notification-item__jira-link"
                      :href="jiraNotificationUrl(row.session) || undefined"
                      target="_blank"
                      rel="noopener noreferrer"
                      @click.stop.prevent="openJiraNotification(row.session)"
                      >Open {{ row.session.meta?.jiraIssueRef?.issueKey }} in Jira</a
                    >
                    <span v-else-if="row.session.category === 'jira'" class="notification-item__jira-unavailable">
                      Jira connection unavailable in this profile.
                    </span>
                    <details
                      v-if="sessionDetails(row.session)"
                      class="notification-item__details"
                      @click.stop
                      @keydown.stop
                    >
                      <summary>Details</summary>
                      <p v-if="sessionDetails(row.session)?.workspaceTitle">
                        Workspace: {{ sessionDetails(row.session)?.workspaceTitle }}
                      </p>
                      <p v-if="sessionDetails(row.session)?.rawError" class="notification-item__raw-error">
                        {{ sessionDetails(row.session)?.rawError }}
                      </p>
                      <p v-if="sessionDetails(row.session)?.path" class="notification-item__path">
                        {{ sessionDetails(row.session)?.path }}
                      </p>
                      <button
                        v-if="sessionDetails(row.session)?.path"
                        type="button"
                        class="quick-action"
                        @click="copyNotificationPath(sessionDetails(row.session)?.path || '', row.session.id)"
                      >
                        {{ copiedPathId === row.session.id ? "Copied" : "Copy path" }}
                      </button>
                    </details>
                    <div v-if="needsNotificationReview(row.session)" class="notification-item__quick-actions">
                      <button
                        type="button"
                        class="quick-action"
                        data-testid="notification-open-result"
                        @click.stop="jump(row.session)"
                      >
                        Open result
                      </button>
                      <button
                        type="button"
                        class="quick-action quick-action--reviewed"
                        data-testid="notification-mark-reviewed"
                        aria-label="Mark reviewed"
                        title="Mark reviewed without opening"
                        @click.stop="notifStore.reviewResult(row.session.viewId, row.session.events[0].id)"
                      >
                        <CheckCheck :size="16" aria-hidden="true" />
                      </button>
                    </div>
                    <div v-else-if="needsNotificationAttention(row.session)" class="notification-item__quick-actions">
                      <template v-if="row.session.meta?.companionQuestion">
                        <button
                          type="button"
                          class="quick-action"
                          data-testid="notification-answer-companion"
                          @click.stop="jump(row.session)"
                        >
                          Answer
                        </button>
                      </template>
                      <template v-else-if="isActionableTerminalWait(row.session)">
                        <button
                          class="quick-action"
                          title="Open the request. Shortcut: Enter."
                          @click.stop="jump(row.session)"
                        >
                          {{ row.session.meta?.taskFailure ? "Open task" : "Open terminal" }}
                        </button>
                        <button
                          v-if="!isPendingNotificationQuestion(row.session)"
                          class="quick-action"
                          title="Dismiss this terminal alert. Shortcut: d."
                          @click.stop="dismiss(row.session)"
                        >
                          Dismiss
                        </button>
                      </template>
                      <template v-else-if="!isSourceOwnedDecision(row.session)">
                        <button
                          v-if="canOpenAttentionDestination(row.session)"
                          class="quick-action"
                          @click.stop="jump(row.session)"
                        >
                          {{ attentionDestinationLabel(row.session) }}
                        </button>
                        <button class="quick-action" @click.stop="acknowledge(row.session)">Acknowledge</button>
                      </template>
                      <span v-if="row.session.category !== 'sandbox'" class="notification-snooze" @click.stop>
                        <button
                          class="quick-action"
                          title="Hide this reminder for ten minutes. The request keeps its original deadline. Shortcut: s."
                          @click="snooze(row.session)"
                        >
                          Snooze 10 min
                        </button>
                        <span class="quick-action notification-snooze-more">
                          <ChevronDown :size="14" aria-hidden="true" />
                          <select
                            aria-label="More snooze options"
                            title="Choose a longer snooze duration"
                            @change="onSnoozeDurationChange(row.session, $event)"
                          >
                            <option value="" disabled selected>More snooze options</option>
                            <option value="30">Snooze 30 min</option>
                            <option value="60">Snooze 60 min</option>
                          </select>
                        </span>
                      </span>
                      <button
                        v-if="
                          isActionableTerminalWait(row.session) &&
                          isPendingNotificationQuestion(row.session) &&
                          !row.session.meta?.companionQuestion
                        "
                        type="button"
                        class="quick-action quick-action--reviewed"
                        aria-label="Mark handled"
                        title="Mark handled without sending an answer. Shortcut: d."
                        @click.stop="dismiss(row.session)"
                      >
                        <CircleCheck :size="16" aria-hidden="true" />
                      </button>
                    </div>
                    <div
                      v-if="row.session.category === 'peer-attachment' && row.session.meta?.path"
                      class="notification-item__quick-actions"
                    >
                      <button
                        type="button"
                        class="quick-action"
                        data-testid="peer-attachment-copy-path"
                        @click.stop="copyNotificationPath(String(row.session.meta?.path), row.session.id)"
                      >
                        {{ copiedPathId === row.session.id ? "Copied" : "Copy path" }}
                      </button>
                    </div>
                    <div v-if="canDiscardOperation(row.session)" class="notification-item__quick-actions">
                      <button
                        class="quick-action"
                        data-testid="discard-operation"
                        title="Forget this failed run and free its idempotency key, so the same request can be started again. Nothing on disk is deleted."
                        @click.stop="discardOperation(row.session)"
                      >
                        Discard
                      </button>
                    </div>
                    <div v-if="isStartReviewAvailable(row.session)" class="notification-item__quick-actions">
                      <button
                        type="button"
                        class="quick-action notification-item__start-review"
                        :disabled="
                          reviewAction.isStarting(row.session.meta || {}) ||
                          Boolean(reviewAction.recordFor(row.session.meta || {})?.operationId)
                        "
                        :aria-label="`Start basic review for ${pullRequestText(row.session)?.prTitle || sessionTitle(row.session)}`"
                        @click.stop="startBasicReview(row.session)"
                      >
                        {{ reviewActionLabel(row.session) }}
                      </button>
                    </div>
                    <p
                      v-if="
                        isStartReviewAvailable(row.session) && reviewAction.recordFor(row.session.meta || {})?.error
                      "
                      class="notification-item__review-error"
                      role="alert"
                    >
                      {{ reviewAction.recordFor(row.session.meta || {})?.error }}
                    </p>
                  </div>
                  <!-- Hard-delete from history. Hidden on "waiting" items so the
                   user is nudged toward Dismiss/Snooze/Jump instead of
                   silently dropping a live alert. -->
                  <button
                    v-if="!needsNotificationAttention(row.session) && !needsNotificationReview(row.session)"
                    class="notification-item__remove"
                    title="Permanently remove just this notification from the history list. Cannot be undone."
                    @click.stop="notifStore.remove(row.session.id)"
                  >
                    &times;
                  </button>
                </div>
              </template>
            </div>
            <button
              v-if="
                group.id === 'activity' &&
                showActivity &&
                !showAllActivity &&
                activitySessions.length > ACTIVITY_PREVIEW_COUNT
              "
              type="button"
              class="notification-inbox__more"
              @click="showAllActivity = true"
            >
              Show all {{ activitySessions.length }} activity items
            </button>
          </section>
        </div>
      </div>
      <template v-if="activeTab === 'alerts' && showAlertNotes">
        <div
          v-if="!alertNotesAllCollapsed"
          class="notification-center__alert-notes-resize"
          data-role="alert-notes-resize"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize notes under alerts"
          tabindex="0"
          :aria-valuenow="alertNotesHeight"
          @pointerdown="startAlertNotesResize"
          @pointermove="moveAlertNotesResize"
          @pointerup="endAlertNotesResize"
          @pointercancel="endAlertNotesResize"
          @lostpointercapture="endAlertNotesResize"
          @keydown="resizeAlertNotesWithKeyboard"
          @dblclick="setAlertNotesHeight(ALERT_NOTES_DEFAULT_HEIGHT, true)"
        ></div>
        <div
          ref="alertNotesHost"
          class="notification-center__alert-notes"
          data-role="alert-notes"
          :style="alertNotesAllCollapsed ? undefined : { height: alertNotesHeight + 'px' }"
        ></div>
      </template>

      <!-- Agents tab — the same rows the sidebar surface renders, with room
           for the full ancestry and the elapsed. The tab stays in the bar even
           when empty: a tab is a place, the chip is the signal. -->
      <div v-if="activeTab === 'agents'" class="notification-center__body">
        <div v-if="runningAgents.length === 0" class="notification-center__empty">No agents running.</div>
        <div v-else class="agent-run-list">
          <button
            v-for="row in runningAgents"
            :key="row.key"
            type="button"
            class="agent-run-item"
            :class="{ 'agent-run-item--in-grid': row.inGrid }"
            :data-agent-key="row.key"
            @click="openAgentRow(row)"
          >
            <span class="agent-run-item__icon" aria-hidden="true">🤖</span>
            <span class="agent-run-item__content">
              <span class="agent-run-item__head">
                <strong class="agent-run-item__title">{{ row.workspaceName }} › {{ row.label }}</strong>
                <span class="agent-run-item__elapsed">{{ elapsedOf(row) }}</span>
              </span>
              <span class="agent-run-item__meta">
                <span v-if="row.ancestry.length" class="agent-run-item__ancestry">{{ row.ancestry.join(" / ") }}</span>
                <span class="agent-run-item__state">{{ row.state }}</span>
                <span v-if="row.gridSlotIndex" class="agent-run-item__slot">slot {{ row.gridSlotIndex }}</span>
              </span>
            </span>
          </button>
        </div>
      </div>

      <!-- Auto-approval trail. Kept mounted only while its tab is open: the
           list queries SQLite on mount, and a dock pinned open all day should
           not do that for a tab nobody is looking at. -->
      <div v-if="activeTab === 'approvals'" class="notification-center__body">
        <ApprovalsPanel
          :api="api"
          :profile-id="activeProfileId"
          :live-approval="lastApproval"
          :live-signal="approvalSignal"
          @jump="navigateToTarget"
          @count="onApprovalCount"
        />
      </div>

      <div v-if="activeTab === 'automations'" class="notification-center__body">
        <AutomationsPanel @open="openAutomation" />
      </div>

      <!-- Performance diagnostics tab -->
      <div v-if="activeTab === 'performance'" class="notification-center__body notification-center__body--perf">
        <PerformancePanel />
      </div>
      <div
        v-if="activeTab === 'usage' && showUsageTab"
        class="notification-center__body notification-center__body--usage"
      >
        <UsageSettings
          :usage-status-bar-visible="usageStatusBarVisible"
          @usage-status-bar-visibility="emit('usage-status-bar-visibility', $event)"
          @open-history="openUsageHistory"
        />
        <AgentUsagePanel />
      </div>
      <div v-if="activeTab === 'notes'" ref="notesHost" class="notification-center__body--notes"></div>
    </aside>
  </Transition>
  <SidebarNotesPanel
    :host="notesHost ?? alertNotesHost"
    :embedded="activeTab === 'alerts'"
    :profile-id="activeProfileId || 'default'"
    :workspace-id="activeWorkspaceId"
    @all-collapsed="alertNotesAllCollapsed = $event"
  />
</template>

<script setup lang="ts">
import { ref, reactive, computed, inject, onMounted, onUnmounted, nextTick, watch, type Component } from "vue";
import {
  isPendingNotificationQuestion,
  isNotificationSnoozed,
  needsNotificationAttention,
  needsNotificationReview,
  useNotificationStore,
  type NotificationInboxSession as NotificationSession,
} from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import { useNotificationProfileScope } from "../../composables/useNotificationProfileScope.js";
import { useNotificationInbox } from "../../composables/useNotificationInbox.js";
import { completedResultLabel } from "../../lib/notification-result.js";
import { isMobileViewport } from "../../composables/useIsNarrow.js";
import { useDismissable } from "../../composables/useDismissable.js";
import {
  collectSupervisedAgents,
  runningAgentElapsedMs,
  formatRunningAgentElapsed,
  type RunningAgentRow,
} from "../../app/selectors.js";
import type { StatePayload, WorkspaceState } from "../../../electron/shared/types/state.js";
import type { OperationFinished } from "../../../electron/shared/operation-events.js";
import {
  REVIEW_PROVIDERS,
  reviewProviderInfo,
  type ReviewProviderId,
} from "../../../electron/shared/review-providers.js";
import PerformancePanel from "./PerformancePanel.vue";
import AgentUsagePanel from "./AgentUsagePanel.vue";
import UsageSettings from "./usage/UsageSettings.vue";
import SidebarNotesPanel from "./SidebarNotesPanel.vue";
import ApprovalsPanel from "./ApprovalsPanel.vue";
import AutomationsPanel from "./AutomationsPanel.vue";
import {
  Activity,
  Bell,
  Bookmark,
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleQuestionMark,
  Clock3,
  Cog,
  FileText,
  Gauge,
  MessageSquare,
  NotebookPen,
  Paperclip,
  Plug,
  ShieldCheck,
  Smartphone,
} from "@lucide/vue";
import SandboxRequestList from "./SandboxRequestList.vue";
import ReviewTrustActions from "./ReviewTrustActions.vue";
import { useSandboxRequestsStore } from "../../stores/sandbox-requests.js";
import { useAutomationActivityStore } from "../../stores/automation-activity.js";
import WorkspaceAttachments from "../workspace/WorkspaceAttachments.vue";
import { attachmentsUnavailableReason } from "../../composables/useAttachmentUpload.js";
import MobileDeviceList from "../mobile/MobileDeviceList.vue";
import { dayBandKey, dayBandLabel } from "../../app/helpers.js";
import { apiKey } from "../../types/keys.js";
import type { Transport } from "../../transport.js";
import { usePullRequestReviewAction, isStartReviewTarget } from "../../composables/usePullRequestReviewAction.js";
import { reviewNotificationText, type ReviewNotificationText } from "../../lib/review-notification-text.js";
import { directQuestion, questionNotificationTitle } from "../../lib/notification-question-copy.js";
import { useJiraIssueLinkRoutes } from "../../composables/useJiraIssueLinkRoutes.js";
import { jiraIssueUrl } from "../../lib/jira-issue-links.js";
import { isTextEntryTarget } from "../../lib/text-entry.js";

const notifStore = useNotificationStore();
const appStore = useAppStore();
const gitUiStore = useGitUiStore();
const sandboxRequests = useSandboxRequestsStore();
const props = defineProps<{ usageStatusBarVisible?: boolean }>();
const emit = defineEmits<{ "usage-status-bar-visibility": [value: boolean] }>();
const usageStatusBarVisible = computed(() => props.usageStatusBarVisible ?? false);
const { sessionInActiveProfile, activeProfileId } = useNotificationProfileScope();
const inbox = useNotificationInbox();
const attentionSessions = inbox.attentionSessions;
const reviewSessions = inbox.reviewSessions;
const snoozedSessions = inbox.snoozedSessions;
const activitySessions = inbox.activitySessions;
const copiedPathId = ref("");
const showAllActivity = ref(false);
const showActivity = ref(false);
const showSnoozed = ref(false);
const ACTIVITY_PREVIEW_COUNT = 8;
const visibleActivitySessions = computed(() =>
  showAllActivity.value ? activitySessions.value : activitySessions.value.slice(0, ACTIVITY_PREVIEW_COUNT),
);
const decisionQueue = inbox.pendingSessions;
const displayedSessions = computed(() => [
  ...decisionQueue.value,
  ...(showSnoozed.value ? snoozedSessions.value : []),
  ...(showActivity.value ? visibleActivitySessions.value : []),
]);

watch(
  () => snoozedSessions.value.length,
  (count) => {
    if (count === 0) showSnoozed.value = false;
  },
);

function clearActivityInProfile(): void {
  notifStore.clearActivity(sessionInActiveProfile);
}
const bodyRef = ref<HTMLElement | null>(null);
const panelRef = ref<HTMLElement | null>(null);
const selectedIndex = ref(0);
// The keyboard list starts with all outstanding work. Next skips expanded history.
const nextQueueItem = computed(() => {
  const index = selectedIndex.value < decisionQueue.value.length ? selectedIndex.value + 1 : 0;
  return decisionQueue.value[index];
});
type TabId =
  "alerts" | "attachments" | "agents" | "automations" | "telegram" | "approvals" | "performance" | "notes" | "usage";
const activeTab = ref<TabId>("alerts");
const notesHost = ref<HTMLElement | null>(null);
const alertNotesHost = ref<HTMLElement | null>(null);
const alertNotesAllCollapsed = ref(false);

const ALERT_NOTES_VISIBLE_KEY = "strideterm.notificationCenter.alertNotesVisible";
const ALERT_NOTES_HEIGHT_KEY = "strideterm.notificationCenter.alertNotesHeight";
const ALERT_NOTES_DEFAULT_HEIGHT = 220;
const ALERT_NOTES_MIN_HEIGHT = 80;
const ALERT_NOTES_MAX_HEIGHT = 2000;

function readAlertNotesPreference(): boolean | null {
  try {
    const saved = localStorage.getItem(ALERT_NOTES_VISIBLE_KEY);
    return saved === null ? null : saved === "1";
  } catch {
    return null;
  }
}

function readAlertNotesHeight(): number {
  try {
    const stored = Number(localStorage.getItem(ALERT_NOTES_HEIGHT_KEY));
    return Number.isFinite(stored) && stored >= ALERT_NOTES_MIN_HEIGHT
      ? Math.min(stored, ALERT_NOTES_MAX_HEIGHT)
      : ALERT_NOTES_DEFAULT_HEIGHT;
  } catch {
    return ALERT_NOTES_DEFAULT_HEIGHT;
  }
}

const alertNotesPreference = ref(readAlertNotesPreference());
const showAlertNotes = computed(() => alertNotesPreference.value ?? !isMobileViewport.value);
const alertNotesHeight = ref(readAlertNotesHeight());

function toggleAlertNotes(): void {
  alertNotesPreference.value = !showAlertNotes.value;
  try {
    localStorage.setItem(ALERT_NOTES_VISIBLE_KEY, showAlertNotes.value ? "1" : "0");
  } catch {
    // Remembering the toggle is a convenience; the panel works without it.
  }
}

function setAlertNotesHeight(height: number, persist = false): void {
  alertNotesHeight.value = Math.round(Math.max(ALERT_NOTES_MIN_HEIGHT, Math.min(ALERT_NOTES_MAX_HEIGHT, height)));
  if (!persist) return;
  try {
    localStorage.setItem(ALERT_NOTES_HEIGHT_KEY, String(alertNotesHeight.value));
  } catch {
    // Remembering the size is a convenience; the panel works without it.
  }
}

let alertNotesDrag: { pointerId: number; startY: number; startHeight: number } | null = null;

function startAlertNotesResize(event: PointerEvent): void {
  if (event.button !== 0 || alertNotesDrag) return;
  alertNotesDrag = { pointerId: event.pointerId, startY: event.clientY, startHeight: alertNotesHeight.value };
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  event.preventDefault();
}

function moveAlertNotesResize(event: PointerEvent): void {
  if (alertNotesDrag?.pointerId !== event.pointerId) return;
  const available = (panelRef.value?.clientHeight ?? Infinity) - 160;
  setAlertNotesHeight(
    Math.min(
      alertNotesDrag.startHeight + alertNotesDrag.startY - event.clientY,
      Math.max(available, ALERT_NOTES_MIN_HEIGHT),
    ),
  );
}

function endAlertNotesResize(event: PointerEvent): void {
  if (alertNotesDrag?.pointerId !== event.pointerId) return;
  alertNotesDrag = null;
  setAlertNotesHeight(alertNotesHeight.value, true);
}

function resizeAlertNotesWithKeyboard(event: KeyboardEvent): void {
  if (event.key === "ArrowUp") setAlertNotesHeight(alertNotesHeight.value + 20, true);
  else if (event.key === "ArrowDown") setAlertNotesHeight(alertNotesHeight.value - 20, true);
  else if (event.key === "Home") setAlertNotesHeight(ALERT_NOTES_DEFAULT_HEIGHT, true);
  else return;
  event.preventDefault();
}
const activeWorkspaceId = computed(() => appStore.myActiveWorkspaceId);
const activeWorkspaceRoot = computed(() => {
  const profileId = activeProfileId.value || "default";
  const workspace = (appStore.payload?.appState?.workspaces || []).find(
    (candidate) => candidate.id === activeWorkspaceId.value && (candidate.profileId || "default") === profileId,
  );
  return typeof workspace?.cwd === "string" ? workspace.cwd : "";
});
const activeWorkspaceName = computed(() => {
  const profileId = activeProfileId.value || "default";
  const workspace = (appStore.payload?.appState?.workspaces || []).find(
    (candidate) => candidate.id === activeWorkspaceId.value && (candidate.profileId || "default") === profileId,
  );
  return workspace?.name || "";
});
const attachmentCopyTargets = computed(() => {
  const profileId = activeProfileId.value || "default";
  return (appStore.payload?.appState?.workspaces || [])
    .filter(
      (candidate) =>
        (candidate.profileId || "default") === profileId &&
        typeof candidate.cwd === "string" &&
        candidate.cwd !== "" &&
        !attachmentsUnavailableReason(candidate),
    )
    .map((candidate) => ({ id: candidate.id, name: candidate.name || candidate.id }));
});
const activeWorkspaceAttachmentsReason = computed(() => {
  const profileId = activeProfileId.value || "default";
  return attachmentsUnavailableReason(
    (appStore.payload?.appState?.workspaces || []).find(
      (candidate) => candidate.id === activeWorkspaceId.value && (candidate.profileId || "default") === profileId,
    ),
  );
});
// The Performance tab is offered on every transport, including the remote /
// mobile client: the terminal-rendering counters it shows (WebGL vs DOM
// renderer, repaint and data rates) are measured inside whichever client is
// looking at them, so they need no host support at all. Only the Electron
// process metrics do — the panel drops those sections by itself when the
// transport can't provide them, which is what this flag describes.
const hasProcessMetrics = computed(() => appStore.supportsPerformanceMetrics);
const showUsageTab = computed(() => {
  const transport = api ?? appStore.getApi?.();
  return typeof transport?.readAgentUsage === "function";
});
const performanceTabTitle = computed(() =>
  hasProcessMetrics.value
    ? "Live CPU / memory of the Electron processes and this window's terminal rendering activity. Diagnostics only run while this tab is open."
    : "Terminal rendering activity for this client — WebGL vs DOM renderer, repaint and data rates. Diagnostics only run while this tab is open.",
);

// The app's transport, injected — never `createTransport()`, which mints a
// second WebSocket on the remote client. Only the Approvals list uses it: it
// reads the audit log and deletes from it.
const api = inject<Transport>(apiKey) ?? null;
async function openUsageHistory(): Promise<void> {
  const transport = api ?? appStore.getApi?.();
  if (typeof transport?.openUsageHistory !== "function") return;
  try {
    await transport.openUsageHistory();
  } catch (cause) {
    notifStore.showError("Could not open usage history", cause);
  }
}
const isPairedUsage = computed(
  () => activeTab.value === "usage" && Boolean(api?.isRemote || appStore.isRemoteTransport),
);
const jiraLinkRoutes = useJiraIssueLinkRoutes(api || appStore.getApi(), activeProfileId);
const reviewAction = usePullRequestReviewAction();

/**
 * Show the Approvals tab when auto-approve is armed OR the profile has a trail.
 *
 * Not "when the setting is on": that would hide the record of what was
 * approved while it WAS on, and the setting can go false on its own —
 * `updateSettings()` disarms it whenever `notifications.agentHook` drops. The
 * evidence has to outlive the switch that produced it. Retention (30 days)
 * eventually empties the trail, and the tab then disappears with it.
 */
const approvalCount = ref(0);
const autoApproveArmed = computed(() =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Boolean((appStore.payload as any)?.appState?.settings?.notifications?.autoApprovePermissions),
);
/**
 * ...and it also stays for as long as the user is standing on it. Clearing
 * the trail from inside the tab would otherwise pull the tab out from under
 * the click that cleared it; this way the empty state explains itself and the
 * tab goes away when the user next moves off it.
 */
const showApprovals = computed(
  () => activeTab.value === "approvals" || autoApproveArmed.value || approvalCount.value > 0,
);
function onApprovalCount(total: number): void {
  approvalCount.value = total;
}

/**
 * The live `approval:recorded` subscription, owned here rather than in the
 * tab: this component's setup runs once for the life of the renderer (only
 * its root element sits behind the open/pinned `v-if`), while the tab mounts
 * and unmounts with every tab switch — and neither transport's
 * `onApprovalRecorded` hands back an unsubscribe, so subscribing there would
 * add a listener per switch and never drop one.
 *
 * It has to be here for a second reason too: an approval that arrives while
 * the dock is on another tab is exactly what makes the Approvals tab APPEAR,
 * and a tab that is not mounted cannot report a count.
 */
const lastApproval = ref<unknown>(null);
const approvalSignal = ref(0);
function onApprovalRecorded(payload: unknown): void {
  lastApproval.value = payload;
  approvalSignal.value += 1;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const profileId = String((payload as any)?.profileId || "");
  if (!activeProfileId.value || profileId === activeProfileId.value) {
    approvalCount.value = Math.max(1, approvalCount.value + 1);
  }
}

/**
 * Cheap probe for "does this profile have any approvals at all?" — one row,
 * for the count that comes with it. Only ever runs while the dock is actually
 * showing, and the tab's own list reports its total back through `@count`
 * once it is open, so this is a bootstrap rather than a poll.
 */
async function probeApprovalCount(): Promise<void> {
  const query = api?.queryApprovalAuditLog;
  if (!query) return;
  try {
    const result = (await query({
      limit: 1,
      ...(activeProfileId.value ? { profileId: activeProfileId.value } : {}),
    })) as { total?: number };
    approvalCount.value = Number(result?.total) || 0;
  } catch {
    // A failed probe just means no tab this time round; the next open retries.
  }
}

// Narrow-panel tab switcher. The tab bar and this dropdown are both rendered;
// a container query decides which one is visible (see notifications.css). The
// open/close state is JS-driven so the dropdown can be dismissed by clicking
// away just like the panel itself.
const tabMenuOpen = ref(false);
const tabMenuRef = ref<HTMLElement | null>(null);
type TaskResultDiff = {
  files: Array<{ path: string; status: string }>;
  diff: string;
  baselineHead: string;
  currentHead: string;
  verifiedHead: string;
  dirty: boolean;
  truncated: boolean;
  error?: string;
};
const taskResultDiffs = reactive(new Map<string, TaskResultDiff | null>());
const taskResultLoads = new Set<string>();

function taskResultState(session: NotificationSession): Record<string, any> | null {
  if (session.category !== "task" || session.events?.[0]?.kind !== "completed") return null;
  const task = (appStore.payload as any)?.taskRunner?.[session.workspaceId];
  if (!task || !task.taskId || task.state !== "completed") return null;
  const eventAt = Date.parse(session.latestAt);
  const startedAt = Date.parse(task.startedAt || "");
  // Alerts can outlive a reset/retry. Never attach a newer task's assignment to an older result.
  if (Number.isFinite(eventAt) && Number.isFinite(startedAt) && startedAt > eventAt) return null;
  return task;
}

function taskResultKey(session: NotificationSession): string {
  return `${session.workspaceId}:${taskResultState(session)?.taskId || ""}`;
}

function taskResultDiff(session: NotificationSession): TaskResultDiff | null | undefined {
  const task = taskResultState(session);
  return task ? taskResultDiffs.get(taskResultKey(session)) : undefined;
}

function taskResultIsStale(session: NotificationSession): boolean {
  const result = taskResultDiff(session);
  return Boolean(result && (result.dirty || !result.verifiedHead || result.currentHead !== result.verifiedHead));
}

async function onTaskResultToggle(event: Event, session: NotificationSession): Promise<void> {
  if (!(event.currentTarget as HTMLDetailsElement).open) return;
  const task = taskResultState(session);
  const key = taskResultKey(session);
  if (!task || taskResultDiffs.has(key) || taskResultLoads.has(key)) return;
  const apiMethod = (appStore.getApi() as any)?.gitTaskResult;
  if (typeof apiMethod !== "function") {
    taskResultDiffs.set(key, { files: [], diff: "", baselineHead: "", currentHead: "", verifiedHead: "", dirty: false, truncated: false, error: "Task change details are unavailable in this app version." });
    return;
  }
  taskResultLoads.add(key);
  try {
    taskResultDiffs.set(key, await apiMethod({ workspaceId: session.workspaceId, taskId: task.taskId }));
  } catch (error) {
    taskResultDiffs.set(key, { files: [], diff: "", baselineHead: "", currentHead: "", verifiedHead: "", dirty: false, truncated: false, error: (error as Error)?.message || "Could not load task changes." });
  } finally {
    taskResultLoads.delete(key);
  }
}

async function openTaskWorktrees(session: NotificationSession): Promise<void> {
  gitUiStore.gitSwitchTab(session.workspaceId, "worktrees");
  const opened = await navigateToTarget({ workspaceId: session.workspaceId, viewId: `git:${session.workspaceId}` });
  if (opened) activeTab.value = "alerts";
}

type MenuTab = { id: TabId; label: string; icon?: Component };
const menuTabs = computed<MenuTab[]>(() => {
  const tabs: MenuTab[] = [
    { id: "alerts", label: "Alerts" },
    { id: "attachments", label: "Attachments", icon: Paperclip },
    { id: "agents", label: "Agents", icon: Bot },
    { id: "automations", label: "Automations", icon: Cog },
    { id: "telegram", label: "Connections", icon: Smartphone },
  ];
  if (showApprovals.value) tabs.push({ id: "approvals", label: "Approvals", icon: ShieldCheck });
  tabs.push(
    { id: "performance", label: "Performance", icon: Activity },
    { id: "notes", label: "Notes", icon: NotebookPen },
  );
  if (showUsageTab.value) tabs.push({ id: "usage", label: "Usage", icon: Gauge });
  return tabs;
});
const activeTabLabel = computed(() => menuTabs.value.find((t) => t.id === activeTab.value)?.label ?? "Alerts");
function selectTab(id: TabId): void {
  activeTab.value = id;
  tabMenuOpen.value = false;
}

// Notes is reached from any tab through its own button; its counterpart goes back to wherever that was.
const tabBeforeNotes = ref<TabId>("alerts");
watch(activeTab, (now, before) => {
  if (now === "notes" && before !== "notes") tabBeforeNotes.value = before;
});
const tabBeforeNotesLabel = computed(
  () => menuTabs.value.find((t) => t.id === tabBeforeNotes.value)?.label ?? "Alerts",
);

// --- Running agents -------------------------------------------------------
// Exactly the same task-only row model the sidebar's RUNNING surface and the
// hero chip render — no second logic and no grid lookup of its own; the
// viewer-owned grid goes in as an explicit argument. Both the list below and
// the tab badge count read this, so the badge can never disagree with the
// sidebar.
const runningAgents = computed((): RunningAgentRow[] => {
  const payload = appStore.payload;
  if (!payload) return [];
  return collectSupervisedAgents({
    workspaces: appStore.filteredWorkspaces as WorkspaceState[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    taskRunnerSnapshot: ((payload as any).taskRunner as Record<string, { state?: string }>) || null,
    workspaceGrid: appStore.workspaceGrid,
  });
});

// --- Automation activity ------------------------------------------------------
// Spins while a run works, blinks while one waits for the user, and counts the
// finished runs nobody has opened the dashboard for yet.
const automationActivity = useAutomationActivityStore();
const automationLive = computed(() => automationActivity.runningCount > 0 || automationActivity.awaitingCount > 0);
const automationIconClass = computed(() => ({
  "notification-center__automation-icon--live": automationLive.value,
  "notification-center__automation-icon--running": automationActivity.runningCount > 0,
  "notification-center__automation-icon--awaiting": automationActivity.awaitingCount > 0,
}));
const automationUnseenBadge = computed(() =>
  automationActivity.unseenCount > 99 ? "99+" : String(automationActivity.unseenCount),
);
const automationUnseenLabel = computed(() => {
  const count = automationActivity.unseenCount;
  const failed = automationActivity.unseenFailedCount;
  return `${count} finished ${count === 1 ? "run" : "runs"} not checked yet${failed ? ` (${failed} failed)` : ""}`;
});
const automationTabTitle = computed(() => {
  const lines = ["Automations — status, upcoming runs, and pause controls."];
  const { runningCount, awaitingCount, unseenCount } = automationActivity;
  if (runningCount) lines.push(`${runningCount} running`);
  if (awaitingCount) lines.push(`${awaitingCount} waiting for your answer`);
  if (unseenCount) lines.push(`${automationUnseenLabel.value} — open its dashboard to clear`);
  return lines.join("\n");
});

// One shared minute clock for the elapsed column — the panel's own 30s tick
// already only runs while the dock is visible or something is snoozed, so the
// rows re-render on it without a second timer.
function elapsedOf(row: RunningAgentRow): string {
  void tick.value;
  return formatRunningAgentElapsed(runningAgentElapsedMs(row, now.value));
}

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
// Selection outline is only shown when the user is actively driving the list
// with the keyboard. Mouse interaction resets it so the panel doesn't look
// like the first row is already "armed" on open.
const keyboardActive = ref(false);

// Items flashing (newly arrived — stay highlighted until the user hovers
// them, so they're still findable on return to the app). Safety timeout
// ensures nothing stays glowing forever if the user ignores it.
const flashingIds = ref(new Set<string>());

// Scroll-state tracking — when the user is scrolled down reading older
// entries and a new alert arrives at the top, we surface a "N new ↑" pill
// instead of silently shifting the list under them.
const NEAR_TOP_PX = 100;
const isNearTop = ref(true);
const unseenCount = ref(0);

function onBodyScroll(): void {
  if (!bodyRef.value) return;
  const atTop = bodyRef.value.scrollTop < NEAR_TOP_PX;
  isNearTop.value = atTop;
  if (atTop) unseenCount.value = 0;
}

function scrollToTopAndClear() {
  if (!bodyRef.value) return;
  bodyRef.value.scrollTo({ top: 0, behavior: "smooth" });
  unseenCount.value = 0;
}

let tickTimer: ReturnType<typeof setInterval> | undefined;
const tick = ref(0);
const now = ref(Date.now());

function startTick() {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    tick.value++;
    now.value = Date.now();
  }, 30_000);
}

function stopTick() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = undefined;
  }
}

onMounted(() => {
  if (notifStore.pinned || notifStore.panelOpen) startTick();
  api?.onApprovalRecorded?.(onApprovalRecorded);
});

onUnmounted(() => {
  stopTick();
});

watch(
  () => notifStore.pinned || notifStore.panelOpen,
  (visible) => {
    if (visible) {
      startTick();
      // Immediately update now so panel opens on fresh data, not stale.
      now.value = Date.now();
    } else {
      stopTick();
    }
  },
);

type TimelineRow =
  | { kind: "separator"; key: string; label: string; session?: undefined }
  | { kind: "snoozed"; key: string; session: NotificationSession }
  | { kind: "item"; key: string; session: NotificationSession; completionLabel?: string };

type TimelineSection = {
  id: "attention" | "review" | "snoozed" | "activity";
  label: string;
  count: number;
  empty: boolean;
  rows: TimelineRow[];
};

// Keep explicit decisions, unreviewed output, snoozes, and quiet history distinct.
const timelineSections = computed((): TimelineSection[] => {
  void tick.value;
  const sections = [
    { id: "attention" as const, label: "Needs you", sessions: attentionSessions.value },
    ...(reviewSessions.value.length > 0
      ? [{ id: "review" as const, label: "Ready to review", sessions: reviewSessions.value }]
      : []),
    ...(snoozedSessions.value.length > 0
      ? [{ id: "snoozed" as const, label: "Snoozed", sessions: snoozedSessions.value }]
      : []),
    { id: "activity" as const, label: "Activity", sessions: visibleActivitySessions.value },
  ];
  return sections.map((section) => {
    const rows: TimelineRow[] = [];
    let lastBand = "";
    for (const s of section.sessions) {
      const d = new Date(s.latestAt);
      const band = dayBandKey(d);
      if (section.id === "activity" && band !== lastBand) {
        rows.push({ kind: "separator", key: `sep-${section.id}-${band}`, label: dayBandLabel(d) });
        lastBand = band;
      }
      if (section.id === "snoozed") {
        rows.push({ kind: "snoozed", key: s.id, session: s });
      } else {
        rows.push({ kind: "item", key: s.id, session: s, completionLabel: sessionCompletionLabel(s) });
      }
    }
    return {
      id: section.id,
      label: section.label,
      count: section.id === "activity" ? activitySessions.value.length : section.sessions.length,
      empty: section.sessions.length === 0,
      rows,
    };
  });
});

watch(
  () => ({
    visible: notifStore.pinned || notifStore.panelOpen,
    alertsActive: activeTab.value === "alerts",
    profileId: activeProfileId.value,
    sessionIds: displayedSessions.value.map((session) => session.id),
  }),
  (view) => notifStore.setNotificationCenterView(view),
  { immediate: true, deep: true, flush: "sync" },
);

// Flat list of sessions for keyboard nav.
const allVisible = displayedSessions;

function notificationRow(id: string): HTMLElement | undefined {
  return Array.from(bodyRef.value?.querySelectorAll<HTMLElement>("[data-notification-session]") || []).find(
    (row) => row.dataset.notificationSession === id,
  );
}

function selectNotification(id: string): void {
  const index = allVisible.value.findIndex((session) => session.id === id);
  if (index >= 0) selectedIndex.value = index;
}

function focusNotification(id: string): void {
  const row = notificationRow(id);
  if (!row) return;
  selectNotification(id);
  keyboardActive.value = true;
  row.focus({ preventScroll: true });
  row.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

let panelOpener: HTMLElement | null = null;
watch(
  () => notifStore.panelOpen,
  async (isOpen) => {
    if (isOpen) {
      panelOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      keyboardActive.value = false;
      await nextTick();
      panelRef.value?.focus();
    }
  },
);

// The probe runs when the dock becomes visible and whenever the profile
// changes — the two moments the answer can differ — and never while the dock
// is closed.
watch(
  () => [notifStore.pinned || notifStore.panelOpen, activeProfileId.value] as const,
  ([visible]) => {
    if (visible) void probeApprovalCount();
  },
  { immediate: true },
);

function onPointerInteract() {
  // Any mouse activity within the panel clears the keyboard-selection outline,
  // so the panel doesn't look like the first row is "armed" when the user is
  // pointing at other rows with the cursor.
  if (keyboardActive.value) keyboardActive.value = false;
}

// When the user pins the panel, focus it once so keyboard nav works without
// requiring a click first.
watch(
  () => notifStore.pinned,
  async (isPinned) => {
    if (isPinned) {
      await nextTick();
      panelRef.value?.focus();
    }
  },
);

// External "open the dock on tab X" requests (the hero's running-agent chip).
// Counter-based for the same reason as focusRequestSignal: a repeat click must
// retrigger even when nothing else changed. Transient UI only.
watch(
  () => notifStore.panelTabRequestSignal,
  () => {
    const requested = notifStore.requestedPanelTab as TabId;
    if (!requested) return;
    // Asking for the approval log IS the reason to show its tab — the
    // membership check below would refuse a tab bar that has not probed yet,
    // and `showApprovals` covers whichever tab is active.
    if (requested === "approvals") {
      activeTab.value = requested;
      return;
    }
    if (menuTabs.value.some((t) => t.id === requested)) activeTab.value = requested;
  },
);

watch(
  () => notifStore.panelSessionRequestSignal,
  async () => {
    const sessionId = notifStore.requestedPanelSessionId;
    if (!sessionId) return;
    if (notifStore.requestedPanelSessionAction === "open-terminal") {
      const session = [...attentionSessions.value, ...reviewSessions.value].find(
        (candidate) => candidate.id === sessionId,
      );
      const terminalDecision =
        session?.state === "waiting" && ["terminal", "task", "rate-limit"].includes(session.category);
      const requestedEventId = notifStore.requestedPanelSessionEventId;
      const currentEventId = session?.events?.[0]?.id || session?.meta?.sourceAlertId;
      const sameEvent = !requestedEventId || requestedEventId === currentEventId;
      if (session && sameEvent && (terminalDecision || needsNotificationReview(session)) && (await jump(session)))
        return;
      if (
        attentionSessions.value.some((candidate) => candidate.id === sessionId) ||
        reviewSessions.value.some((candidate) => candidate.id === sessionId) ||
        activitySessions.value.some((candidate) => candidate.id === sessionId) ||
        snoozedSessions.value.some((candidate) => candidate.id === sessionId)
      ) {
        notifStore.openPanelOnSession(sessionId);
      }
      return;
    }
    activeTab.value = "alerts";
    if (activitySessions.value.some((session) => session.id === sessionId)) {
      showActivity.value = true;
      showAllActivity.value = true;
    }
    if (snoozedSessions.value.some((session) => session.id === sessionId)) showSnoozed.value = true;
    await nextTick();
    const row = notificationRow(sessionId);
    if (!row) return;
    const details = row.querySelector("details");
    if (details) details.open = true;
    focusNotification(sessionId);
  },
);

// External focus requests (e.g. Ctrl+Shift+N shortcut). Counter-based so
// repeated presses retrigger focus even when state didn't change.
watch(
  () => notifStore.focusRequestSignal,
  async () => {
    await nextTick();
    panelRef.value?.focus();
  },
);

watch([allVisible, () => decisionQueue.value.length], ([list, pending], [previousList, previouslyPending]) => {
  const index = selectedIndex.value;
  const retained = list.findIndex((s) => s.id === previousList[index]?.id);
  const focused = document.activeElement;
  const focusedId = focused?.closest<HTMLElement>("[data-notification-session]")?.dataset.notificationSession;
  // Keep the user's place on new arrivals. After handling a request, continue through the remaining decisions.
  if (index < previouslyPending && pending > 0 && (retained < 0 || retained >= pending)) {
    selectedIndex.value = Math.min(index, pending - 1);
  } else {
    selectedIndex.value = retained >= 0 ? retained : Math.max(0, Math.min(index, list.length - 1));
  }
  if (focusedId && focusedId === previousList[index]?.id && focusedId !== list[selectedIndex.value]?.id) {
    nextTick(() => {
      if (document.activeElement !== focused && document.activeElement !== document.body) return;
      const current = allVisible.value[selectedIndex.value];
      if (current) focusNotification(current.id);
      else panelRef.value?.focus({ preventScroll: true });
    });
  }
  if (!list.length) unseenCount.value = 0;
});

// Flash both newly-appeared sessions AND existing sessions whose latestAt
// advanced (i.e. a new event landed on the same thread — e.g. Claude Code
// completed a second task after the first). Tracking `latestAt` per session
// means the re-bubble up to the top is accompanied by a pulse so the user
// recognises "this is the session I saw before, just updated".
//
// If the app window is not focused when the event arrives, we queue the id
// into `pendingFlashIds` and promote them on focus — so flashes aren't
// missed while the user is in another app.
const seenLatestAt = new Map<string, string>(); // sessionId → latestAt (ISO)
const pendingFlashIds = new Set<string>();
let flashSeeded = false;

function triggerFlash(id: string): void {
  flashingIds.value.add(id);
  // Force reactivity on the Set (Vue doesn't track Set.add mutations).
  flashingIds.value = new Set(flashingIds.value);
  // No safety timeout — flash persists until pointermove within the item
  // clears it. Using pointermove (not pointerenter) is deliberate: Chromium dispatches
  // pointerenter on layout-induced element-under-pointer changes, which would
  // wipe a flash the instant the list re-ordered under a stationary cursor.
}

function clearFlash(id: string): void {
  if (!flashingIds.value.has(id)) return;
  flashingIds.value.delete(id);
  flashingIds.value = new Set(flashingIds.value);
}

function smoothScrollToTop() {
  nextTick(() => {
    bodyRef.value?.scrollTo({ top: 0, behavior: "smooth" });
  });
}

// Decide how to surface a newly-arrived session:
//  - panel not visible → no-op (bell badge + toast already alert)
//  - user is near the top → flash + smooth-scroll so the item is visible
//    and items below slide down naturally
//  - user is scrolled down reading → flash + increment unseenCount so the
//    "N new ↑" pill surfaces; don't yank their scroll position
function surfaceNewItem(id: string): void {
  const panelVisible = notifStore.pinned || notifStore.panelOpen;
  if (!panelVisible) return;
  triggerFlash(id);
  if (isNearTop.value) {
    smoothScrollToTop();
  } else {
    unseenCount.value += 1;
  }
}

watch(
  () => attentionSessions.value.map((s) => ({ id: s.id, latestAt: s.latestAt })),
  (snapshot) => {
    if (!flashSeeded) {
      for (const s of snapshot) seenLatestAt.set(s.id, s.latestAt);
      flashSeeded = true;
      return;
    }
    const hasFocus = typeof document !== "undefined" && document.hasFocus();
    for (const { id, latestAt } of snapshot) {
      const prev = seenLatestAt.get(id);
      if (prev === latestAt) continue;
      seenLatestAt.set(id, latestAt);
      if (hasFocus) {
        surfaceNewItem(id);
      } else {
        pendingFlashIds.add(id);
      }
    }
  },
  { immediate: true },
);

function onWindowFocus() {
  if (pendingFlashIds.size === 0) return;
  const ids = [...pendingFlashIds];
  pendingFlashIds.clear();
  // Drain all at once — if several alerts piled up while away, they all
  // pulse in sync, which reads as "these are the new ones" at a glance.
  for (const id of ids) surfaceNewItem(id);
}

onMounted(() => window.addEventListener("focus", onWindowFocus));
onUnmounted(() => window.removeEventListener("focus", onWindowFocus));

function relativeTime(isoString: string): string {
  void tick.value;
  const diff = Date.now() - new Date(isoString).getTime();
  if (diff < 60_000) return "just now";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function failedWorkResult(s: NotificationSession): boolean {
  if (s.meta?.taskFailure || s.meta?.automationFailure) return true;
  if (typeof s.meta?.exitCode === "number" && s.meta.exitCode !== 0) return true;
  return (
    s.events[0]?.kind === "error" &&
    s.meta?.kind !== "connection-error" &&
    ["terminal", "task", "automation", "operation"].includes(s.category)
  );
}

function sessionIcon(s: NotificationSession) {
  if (s.state === "resolved" && isQuestionEvent(s)) return CircleCheck;
  if (isPendingNotificationQuestion(s)) return CircleQuestionMark;
  if (failedWorkResult(s)) return CircleAlert;
  if (needsNotificationReview(s)) return FileText;
  if (s.meta?.kind === "connection-error") return Plug;
  if (s.events[0]?.kind === "error" || s.category === "rate-limit") return CircleAlert;
  if (s.state === "waiting") return Clock3;
  if (s.category === "mobile") return Smartphone;
  if (s.category === "jira") return Bookmark;
  if (s.category === "review") return MessageSquare;
  if (s.state === "finished" || s.state === "resolved") return CircleCheck;
  return Bell;
}

function sessionCompletionLabel(s: NotificationSession): string | undefined {
  if (needsNotificationAttention(s) || isQuestionEvent(s)) return undefined;
  return completedResultLabel(s.events[0], s.category, s.meta);
}

function jiraNotificationUrl(s: NotificationSession): string | null {
  if (s.category !== "jira" || String(s.meta?.profileId || "default") !== String(activeProfileId.value || "default"))
    return null;
  const ref = s.meta?.jiraIssueRef;
  if (
    !ref ||
    ref.provider !== "jira" ||
    typeof ref.connectionId !== "string" ||
    typeof ref.issueId !== "string" ||
    typeof ref.issueKey !== "string" ||
    !/^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/i.test(ref.issueKey)
  )
    return null;
  const route = jiraLinkRoutes.routes.value.find((item) => item.connectionId === ref.connectionId);
  return route ? jiraIssueUrl(route, ref.issueKey) : null;
}

async function openJiraNotification(s: NotificationSession): Promise<void> {
  const url = jiraNotificationUrl(s);
  if (!url) return;
  try {
    const transport = api || appStore.getApi();
    if (!transport?.openExternal) throw new Error("Opening links is unavailable in this client.");
    await transport.openExternal(url);
  } catch (error) {
    notifStore.showError("Could not open the Jira issue", error, { profileId: activeProfileId.value });
  }
}

function isPullRequestNotification(s: NotificationSession): boolean {
  const kind = s.meta?.reviewActionKind || s.meta?.kind;
  return s.category === "review" && (kind === "pr-new" || kind === "pr-ready");
}

function providerLabel(s: NotificationSession): string {
  return reviewProviderInfo(s.meta?.provider)?.label || "";
}

function providerPrNoun(s: NotificationSession): string {
  return reviewProviderInfo(s.meta?.provider)?.prNoun || "pull request";
}

function pullRequestDraftState(s: NotificationSession): "draft" | "ready" | "" {
  return s.meta?.draftState === "draft" || s.meta?.draftState === "ready" ? s.meta.draftState : "";
}

function isStartReviewAvailable(s: NotificationSession): boolean {
  return s.category === "review" && isStartReviewTarget(s.meta);
}

function reviewActionLabel(s: NotificationSession): string {
  const record = s.meta ? reviewAction.recordFor(s.meta) : undefined;
  if (record?.operationId) return "Review starting…";
  if (s.meta && reviewAction.isStarting(s.meta)) return "Starting…";
  return record?.error ? "Retry basic review" : "Start basic review";
}

async function startBasicReview(s: NotificationSession): Promise<void> {
  if (!api) {
    notifStore.showError("Could not start review", "The review action is unavailable in this client.", {
      profileId: String(s.meta?.profileId || ""),
    });
    return;
  }
  try {
    const record = await reviewAction.start(s.meta || {}, api);
    if (record?.outcome) await reconcileReviewOperationResults([record.outcome]);
    else await reconcileReviewOperationResults(appStore.payload?.operations?.lastResults);
  } catch (error) {
    // A click on the error opens the pull request the review was for, like its own notification does.
    const target = resolveJumpTarget(s);
    notifStore.showError("Could not start review", error, {
      profileId: String(s.meta?.profileId || ""),
      workspaceId: target.workspaceId,
      viewId: target.viewId,
    });
  }
}

function sessionTitle(s: NotificationSession): string {
  // A phone session belongs to no workspace or tab; the event title ("Phone connected") says it all.
  if (s.category === "mobile") return s.events?.[0]?.title || "Phone connected";
  if (s.category === "review") {
    // The latest event title already reads "New comment on repo #123" etc.,
    // so prefer it over the workspace › tab composition used for terminal
    // notifications (those are nameless per-tab alerts).
    const latest = s.events?.[0];
    return latest?.title || s.workspaceName || "Pull request";
  }
  // An app error or a docker/git result belongs to no tab, so "workspace › tab"
  // would print placeholders — the event names itself instead.
  if (!s.viewId && !s.tabName) {
    const title = s.events?.[0]?.title || "Notification";
    const workspaces = appStore.payload?.appState?.workspaces || [];
    const wsName = s.workspaceName || workspaces.find((w) => w.id === s.workspaceId)?.name || "";
    return wsName ? `${wsName} › ${title}` : title;
  }
  const wsName = s.workspaceName || s.workspaceId || "Workspace";
  const tab = s.tabName || s.viewId || "Tab";
  return `${wsName} › ${tab}`;
}

function sessionHeadline(s: NotificationSession): string {
  if (s.meta?.companionQuestion && s.state === "waiting") return "Your decision";
  if (s.category === "review-trust")
    return s.state === "resolved" ? "Folder trust decision recorded" : "Review folder trust";
  if (s.category === "automation" && needsNotificationAttention(s)) {
    return s.events?.[0]?.title || sessionTitle(s);
  }
  if (s.category === "sandbox") {
    if (s.state === "waiting") return "Review network access";
    return s.events?.[0]?.title || s.events?.[0]?.body || sessionTitle(s);
  }
  if (s.state === "resolved" && isQuestionEvent(s)) {
    return "Question handled";
  }
  if (isPendingNotificationQuestion(s)) {
    const title = s.events[0]?.title || "";
    return questionNotificationTitle(
      title.startsWith("Permission needed:") ? title : directQuestion(title),
      s.events[0]?.body,
    );
  }
  if (s.state === "waiting" && (s.category === "rate-limit" || s.category === "task") && s.events[0]?.title)
    return s.events[0].title;
  if (s.state === "waiting") return "Waiting for input";
  return sessionTitle(s);
}

function sessionContext(s: NotificationSession): string {
  const isHistoricalDecision =
    s.state === "resolved" && (isSourceOwnedDecision(s) || (s.category === "terminal" && isQuestionEvent(s)));
  if (!needsNotificationAttention(s) && !isHistoricalDecision) return "";
  const parts = [s.workspaceName, s.tabName].filter((part) => typeof part === "string" && part.trim());
  return parts.join(" · ");
}

function snoozedHeadline(s: NotificationSession): string {
  return sessionHeadline(s);
}

function snoozedSource(s: NotificationSession): string {
  const workspace = s.workspaceName || s.workspaceId;
  const source = [workspace, s.tabName].filter((part) => typeof part === "string" && part.trim());
  return source.join(" · ") || s.category.replaceAll("-", " ");
}

function snoozedState(s: NotificationSession): string {
  if (s.state === "waiting") return "Still waiting";
  if (s.state === "finished") return "Finished";
  return "Resolved";
}

function localReminderTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp));
}

function relativeReminderTime(timestamp: number): string {
  const minutes = Math.max(0, Math.ceil((timestamp - now.value) / 60_000));
  return minutes ? `in ${minutes} min` : "now";
}

async function restoreSnoozed(sessionId: string): Promise<void> {
  notifStore.unsnooze(sessionId);
  await nextTick();
  if (activitySessions.value.some((session) => session.id === sessionId)) {
    showActivity.value = true;
    showAllActivity.value = true;
    await nextTick();
  }
  if (notificationRow(sessionId)) {
    focusNotification(sessionId);
    return;
  }
  const disclosure = bodyRef.value?.querySelector<HTMLButtonElement>('[aria-controls="notification-snoozed-items"]');
  if (disclosure) disclosure.focus();
  else panelRef.value?.focus();
}

/** Resolve the profile name for a notification session, returns "" for unknown. */
function sessionProfileLabel(s: NotificationSession): string {
  const profileId = s.meta?.profileId || "";
  if (!profileId) return "";
  // The active profile is where the user already is — naming it on every card
  // costs a row and tells them nothing. Only a FOREIGN profile is worth the
  // tag, and that is exactly when the click also asks to switch profiles.
  // Compared against the SAME activeProfileId the visibility filter above
  // uses, so the tag and the filter can never disagree about "mine".
  if (profileId === activeProfileId.value) return "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const profiles = (appStore.payload?.appState?.profiles || []) as any[];
  const profile = profiles.find((p) => p.id === profileId);
  return profile?.name || "";
}

function pullRequestText(s: NotificationSession): ReviewNotificationText | null {
  if (s.category !== "review") return null;
  const latest = s.events?.[0];
  const text = reviewNotificationText(latest?.title, latest?.body, s.meta?.pullRequestTitle);
  return text.prTitle ? text : null;
}

function sessionBody(s: NotificationSession): string {
  const latest = s.events?.[0];
  if (!latest) return "";
  // Terminal results already name their workspace, tab and failure code in the header.
  if (latest.reviewable && s.category === "terminal" && latest.kind === "completed") return "";
  const body = latest.body || latest.title || "";
  if (
    (s.state === "waiting" &&
      latest.kind === "waiting" &&
      body === `${s.tabName} in ${s.workspaceName} is waiting for input.`) ||
    isBareAskUserQuestion(s) ||
    /^(?:waiting for input|agent needs input|your agent is waiting for your answer in the terminal)\.?$/iu.test(
      body.trim(),
    )
  ) {
    return "";
  }
  return body;
}

function hasLongTerminalPrompt(session: NotificationSession): boolean {
  if (!["terminal", "task"].includes(session.category) || !isPendingNotificationQuestion(session)) return false;
  const prompt = sessionBody(session);
  return prompt.length > 180 || prompt.includes("\n");
}

function isBareAskUserQuestion(s: NotificationSession): boolean {
  return /^AskUserQuestion\s*$/iu.test(`${s.events?.[0]?.body || s.events?.[0]?.title || ""}`.trim());
}

function isQuestionEvent(s: NotificationSession): boolean {
  return s.events?.[0]?.kind === "question" || isBareAskUserQuestion(s);
}

function isSourceOwnedDecision(s: NotificationSession): boolean {
  return s.category === "sandbox" || s.category === "review-trust";
}

function isActionableTerminalWait(s: NotificationSession): boolean {
  return (
    needsNotificationAttention(s) &&
    s.state === "waiting" &&
    ["terminal", "task", "rate-limit"].includes(s.category) &&
    !isSourceOwnedDecision(s)
  );
}

function canOpenAttentionDestination(s: NotificationSession): boolean {
  if (!appStore.payload) return false;
  const target = resolveJumpTarget(s);
  return Boolean(target.workspaceId);
}

function attentionDestinationLabel(s: NotificationSession): string {
  if (s.category === "review") return s.meta?.kind === "connection-error" ? "Open connection" : "Open review";
  if (s.category === "automation") return "Open automation";
  return "Open destination";
}

function sessionDetails(s: NotificationSession): NotificationSession["events"][number]["details"] {
  return s.events?.[0]?.details;
}

async function copyNotificationPath(path: string, sessionId: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(path);
    copiedPathId.value = sessionId;
    setTimeout(() => {
      if (copiedPathId.value === sessionId) copiedPathId.value = "";
    }, 1500);
  } catch (error) {
    copiedPathId.value = "";
    notifStore.showError("Could not copy the path", error);
  }
}

function itemClass(s: NotificationSession): Record<string, boolean> {
  const attention = needsNotificationAttention(s);
  const reviewPending = needsNotificationReview(s);
  const provider = s.meta?.provider || "";
  const providerSuffix = reviewProviderInfo(provider)?.workspaceKind || "";
  // Flash (warm pulse + icon shake) is meant to draw the eye to something new.
  // Once the user has acted on the session (resolved: jumped/dismissed/snoozed),
  // the row goes grey and any ongoing flash should stop — otherwise the shake
  // keeps running on an item the user already handled.
  const shouldFlash = attention && s.state !== "resolved" && flashingIds.value.has(s.id);
  const cls: Record<string, boolean> = {
    "notification-item--urgent": attention && s.urgency === "urgent",
    "notification-item--unread": attention && s.state === "waiting",
    "notification-item--activity": !attention,
    "notification-item--review-pending": reviewPending,
    "notification-item--failed": failedWorkResult(s),
    "notification-item--selected": keyboardActive.value && displayedSessions.value[selectedIndex.value]?.id === s.id,
    "notification-item--review": s.category === "review",
    [`notification-item--${s.state}`]: !reviewPending,
    "notification-item--flash": shouldFlash,
  };
  if (s.category === "review" && providerSuffix) {
    cls[`notification-item--review-${providerSuffix}`] = true;
  }
  return cls;
}

type ReviewInboxFocus = {
  provider: ReviewProviderId;
  connectionId: string;
  prKey: string;
  profileId: string;
  workspaceId: string;
};
type ReviewCommentFocus = ReviewInboxFocus & {
  target: import("../../../electron/shared/review-notification-target.js").ReviewNotificationCommentTarget;
};

type ReviewConnectionSettings = { id: string; profileId?: string; enabled?: boolean };
type ReviewProviderSettings = { connections?: ReviewConnectionSettings[] };
type ReviewIntegrations = Record<string, ReviewProviderSettings>;

function resolveReviewInboxFocus(s: NotificationSession): ReviewInboxFocus | null {
  const info = reviewProviderInfo(s.meta?.provider);
  if (!info) return null;
  const provider = info.id;
  const connectionId = String(s.meta?.connectionId || "");
  const prKey = String(s.meta?.prKey || "");
  if (!connectionId || !prKey) return null;
  const settings = appStore.payload?.appState?.settings?.integrations as ReviewIntegrations | undefined;
  const providerSettings = settings?.[info.settingsKey];
  const connection = providerSettings?.connections?.find((item) => item.id === connectionId);
  const profileId = String(s.meta?.profileId || connection?.profileId || "default");
  if (connection && String(connection.profileId || "default") !== profileId) return null;
  return { provider, connectionId, prKey, profileId, workspaceId: "" };
}

function resolveJumpTarget(s: NotificationSession): {
  workspaceId: string;
  viewId: string;
  pullRequestFocus?: ReviewInboxFocus;
  reviewCommentFocus?: ReviewCommentFocus;
} {
  if (s.category !== "review") {
    if (s.meta?.companionQuestion || s.meta?.taskFailure) {
      const workspace = appStore.payload?.appState?.workspaces?.find((item) => item.id === s.workspaceId);
      const dashboard = workspace?.panels?.find((panel) => panel.command === "__task-dashboard__");
      return {
        workspaceId: s.workspaceId || "",
        viewId: dashboard ? `task-dashboard:${dashboard.id}` : s.viewId || "",
      };
    }
    if (s.category === "automation") {
      const workspaceId = s.workspaceId || "";
      const workspace = appStore.payload?.appState?.workspaces?.find((item) => item.id === workspaceId);
      const dashboard = workspace?.panels?.find((panel) => panel.command === "__automation-dashboard__");
      return { workspaceId, viewId: dashboard ? `automation-dashboard:${dashboard.id}` : "" };
    }
    if (s.category === "jira") {
      const workspaceId = s.workspaceId || "";
      return { workspaceId, viewId: workspaceId ? `jira:${workspaceId}` : "" };
    }
    // Follow the tab to wherever it is currently PRESENTED: a Primary alerting
    // mid-companion-loop lives in the task workspace, and jumping to its owner
    // would land on a workspace that no longer shows it. Ownership is
    // unchanged — only the destination of this click is.
    const viewId = s.viewId || "";
    const workspaceId = s.meta?.alertSessionId ? viewId.split(":")[0] : s.workspaceId || "";
    const panelId = viewId.startsWith(`${workspaceId}:`) ? viewId.slice(workspaceId.length + 1) : "";
    const host = panelId ? appStore.getCompanionPrimaryHost(workspaceId, panelId) : null;
    if (host) return { workspaceId: host.taskWorkspaceId, viewId: host.viewId };
    return { workspaceId, viewId };
  }
  const workspaces = appStore.payload?.appState?.workspaces || [];
  const focus = resolveReviewInboxFocus(s);
  if (!focus) {
    if (s.meta?.kind !== "connection-error") return { workspaceId: "", viewId: "" };
    const info = reviewProviderInfo(s.meta?.provider);
    if (!info) return { workspaceId: "", viewId: "" };
    const connectionId = String(s.meta?.connectionId || "");
    const settings = appStore.payload?.appState?.settings?.integrations as ReviewIntegrations | undefined;
    const providerSettings = settings?.[info.settingsKey];
    const connection = providerSettings?.connections?.find((item) => item.id === connectionId);
    if (!connectionId || !connection) return { workspaceId: "", viewId: "" };
    const profileId = String(s.meta?.profileId || connection.profileId || "default");
    if (String(connection.profileId || "default") !== profileId) return { workspaceId: "", viewId: "" };
    const inboxKind = info.workspaceKind;
    const inbox = workspaces.find(
      (workspace) => workspace.kind === inboxKind && String(workspace.profileId || "default") === profileId,
    );
    return { workspaceId: inbox?.id || "", viewId: "" };
  }
  const directIds = [s.meta?.reviewWorkspaceId, s.meta?.existingWorkspaceId, s.workspaceId]
    .map((id) => String(id || ""))
    .filter(Boolean);
  const direct = directIds
    .map((id) =>
      workspaces.find(
        (workspace) =>
          workspace.id === id &&
          String(workspace.profileId || "default") === focus.profileId &&
          workspace.review?.provider === focus.provider &&
          workspace.review?.connectionId === focus.connectionId &&
          workspace.review?.prKey === focus.prKey,
      ),
    )
    .find(Boolean);
  const currentReview =
    direct ||
    workspaces.find(
      (workspace) =>
        String(workspace.profileId || "default") === focus.profileId &&
        workspace.review?.provider === focus.provider &&
        workspace.review?.connectionId === focus.connectionId &&
        workspace.review?.prKey === focus.prKey,
    );
  const commentTarget =
    s.meta?.kind === "pr-new-comment" ? (s.meta?.commentTarget as ReviewCommentFocus["target"] | undefined) : undefined;
  if (currentReview) {
    return {
      workspaceId: currentReview.id,
      viewId: "",
      reviewCommentFocus: commentTarget
        ? { ...focus, workspaceId: currentReview.id, target: commentTarget }
        : undefined,
    };
  }

  const settings = appStore.payload?.appState?.settings?.integrations as ReviewIntegrations | undefined;
  const focusInfo = REVIEW_PROVIDERS[focus.provider];
  const providerSettings = settings?.[focusInfo.settingsKey];
  const connection = providerSettings?.connections?.find((item) => item.id === focus.connectionId);
  if (!connection || connection.enabled === false) return { workspaceId: "", viewId: "" };
  const inboxKind = focusInfo.workspaceKind;
  const inbox = workspaces.find(
    (workspace) => workspace.kind === inboxKind && String(workspace.profileId || "default") === focus.profileId,
  );
  return {
    workspaceId: inbox?.id || "",
    viewId: "",
    pullRequestFocus: inbox ? { ...focus, workspaceId: inbox.id } : undefined,
  };
}

/**
 * Navigate the app to a workspace/view, asking first when the target lives in
 * another profile. Shared by the Alerts jump and the Agents tab so the two
 * cannot drift. A result carries its identity across the workspace switch.
 */
async function navigateToTarget(
  target: { workspaceId: string; viewId: string },
  reviewEventId?: string,
): Promise<boolean> {
  if (!target.workspaceId || !appStore.payload) return false;

  // Resolve the target workspace's profile and compare with the active profile.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const workspaces = (appStore.payload.appState?.workspaces || []) as any[];
  const targetWs = workspaces.find((w) => w.id === target.workspaceId);
  const targetProfileId = targetWs ? targetWs.profileId || "default" : null;
  const currentProfileId = appStore.myActiveProfileId || "default";

  if (targetProfileId && targetProfileId !== currentProfileId) {
    // Target session lives in another profile — ask before switching.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const profiles = (appStore.payload.appState?.profiles || []) as any[];
    const targetProfile = profiles.find((p) => p.id === targetProfileId);
    const profileName = targetProfile?.name || targetProfileId;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const confirmed = await (appStore as any).confirmInApp({
      title: "Switch profile?",
      message: `This session is in profile "${profileName}". Switch to that profile to open it?`,
      confirmLabel: "Switch",
      cancelLabel: "Cancel",
    });
    if (!confirmed) return false;
    const switched = await notifStore.runWithToast("Switch profile failed", () =>
      appStore.activateProfile(targetProfileId),
    );
    if (!switched) return false;
  }

  const activeWsId = appStore.myActiveWorkspaceId;
  if (activeWsId !== target.workspaceId) {
    // Route through the grid-aware wrapper so jumping to a non-grid
    // workspace from a notification doesn't dissolve the user's split.
    const opened = await notifStore.runWithToast("Open workspace failed", () =>
      appStore.activateWorkspaceInGrid(target.workspaceId),
    );
    if (!opened) return false;
  }
  if (target.viewId) {
    const opened = await notifStore.runWithToast("Open tab failed", () =>
      reviewEventId
        ? appStore.activateView(target.viewId, { requireConfirmation: true, reviewEventId })
        : appStore.activateView(target.viewId),
    );
    if (!opened) return false;
  }
  return true;
}

async function openAutomation(workspaceId: string): Promise<void> {
  const workspace = (appStore.filteredWorkspaces as WorkspaceState[]).find(
    (item) => item.id === workspaceId && item.kind === "automation",
  );
  if (!workspace) return;
  const dashboard = workspace.panels?.find((panel) => panel.command === "__automation-dashboard__");
  const opened = await navigateToTarget({
    workspaceId,
    viewId: dashboard ? `automation-dashboard:${dashboard.id}` : "",
  });
  if (opened && !notifStore.pinned) notifStore.closePanel();
}

const reviewNavigationInFlight = new Set<string>();

async function navigateToStartedReview(record: {
  operationId?: string;
  workspaceId?: string;
  profileId?: string;
}): Promise<void> {
  const operationId = record.operationId || "";
  const workspaceId = record.workspaceId || "";
  if (!operationId || !workspaceId || reviewNavigationInFlight.has(operationId)) return;
  if (record.profileId && record.profileId !== (activeProfileId.value || "default")) {
    reviewAction.markNavigated(operationId);
    return;
  }
  reviewNavigationInFlight.add(operationId);
  try {
    let targetExists =
      appStore.payload?.appState?.workspaces?.some((workspace) => workspace.id === workspaceId) || false;
    if (!targetExists && api?.getState) {
      const state = await api.getState();
      if ("appState" in state) appStore.adoptPayload(state as StatePayload);
      targetExists = appStore.payload?.appState?.workspaces?.some((workspace) => workspace.id === workspaceId) || false;
    }
    // The operation event can beat the workspace broadcast. Keep its accepted
    // id in local storage; the next authoritative payload will try navigation
    // again once the workspace arrives.
    if (!targetExists) return;
    const navigated = await navigateToTarget({ workspaceId, viewId: "" });
    if (navigated) reviewAction.markNavigated(operationId);
  } catch {
    // The start result remains persisted and can be reconciled on the next state push.
  } finally {
    reviewNavigationInFlight.delete(operationId);
  }
}

async function reconcileReviewOperationResults(rawResults: unknown): Promise<void> {
  if (!Array.isArray(rawResults)) return;
  for (const raw of rawResults) {
    if (!raw || typeof raw !== "object" || !("kind" in raw) || raw.kind !== "review.start") continue;
    const operation = raw as OperationFinished;
    const currentProfileId = activeProfileId.value || "default";
    if (operation.profileId && operation.profileId !== currentProfileId) continue;
    if (!("result" in operation)) {
      reviewAction.reconcileFinished(operation);
      continue;
    }
    const record = reviewAction.reconcileFinished({
      ...operation,
      result: {
        ...operation.result,
        workspaceId: operation.result.workspaceId || operation.workspaceId,
      },
    });
    if (record?.workspaceId) await navigateToStartedReview(record);
  }
}

watch(
  () => [
    appStore.payload?.operations?.lastResults,
    appStore.payload?.appState?.workspaces,
    activeProfileId.value,
    reviewAction.records.value,
  ],
  ([rawResults]) => reconcileReviewOperationResults(rawResults),
  { immediate: true },
);

async function jumpToSandboxRequest(s: NotificationSession): Promise<boolean> {
  const record = sandboxRequests.records.find((item) => item.workspaceId === s.workspaceId);
  return navigateToTarget({ workspaceId: s.workspaceId, viewId: record?.sessionId || "" });
}

/** The review agent's own terminal; the entry stays, it is the question and its button. */
async function openReviewTrustTerminal(s: NotificationSession): Promise<boolean> {
  return navigateToTarget({ workspaceId: s.workspaceId, viewId: s.viewId.replace(/^review-trust:/u, "") });
}

async function jump(s: NotificationSession): Promise<boolean> {
  // The entry is the question itself: opening the tab that asked neither answers nor resolves it, and the dock
  // stays open so the buttons are still in reach.
  let navigated: boolean;
  if (s.category === "sandbox") {
    navigated = await jumpToSandboxRequest(s);
  } else if (s.category === "review-trust") {
    navigated = await openReviewTrustTerminal(s);
  } else {
    const target = resolveJumpTarget(s);
    navigated = await navigateToTarget(target, needsNotificationReview(s) ? s.events[0].id : undefined);
    if (navigated && target.pullRequestFocus) appStore.requestInboxPullRequestFocus(target.pullRequestFocus);
    if (navigated && target.reviewCommentFocus) appStore.requestReviewCommentFocus(target.reviewCommentFocus);

    // Connection-error notifications have no PR / review workspace to land on —
    // resolveJumpTarget routed us to the provider inbox above. Ask that inbox to
    // switch to its Connections tab and highlight the failing connection so the
    // click leads to the actual problem instead of the default PR list.
    if (navigated && s.meta?.kind === "connection-error" && s.meta?.connectionId) {
      appStore.requestInboxConnectionFocus(s.meta.provider || "", s.meta.connectionId);
    }
  }
  if (!navigated) return false;
  // A question still needs an answer at its source.
  if (!notifStore.pinned) notifStore.closePanel();
  return true;
}

/**
 * Open the workspace/view a running agent lives in. Navigation only: a running
 * agent is not a notification, so no thread is resolved and no badge changes.
 */
async function openAgentRow(row: RunningAgentRow): Promise<void> {
  const navigated = await navigateToTarget({ workspaceId: row.hostWorkspaceId, viewId: row.viewId });
  if (!navigated) return;
  // A pinned dock is a place the user chose to keep open; an overlay would
  // otherwise cover the very thing they just navigated to.
  if (!notifStore.pinned) notifStore.closePanel();
}

function canDiscardOperation(s: NotificationSession): boolean {
  return (
    s.category === "operation" &&
    typeof s.meta?.operationId === "string" &&
    !s.workspaceId &&
    s.events?.[0]?.kind === "error" &&
    typeof api?.discardOperation === "function"
  );
}

async function discardOperation(s: NotificationSession): Promise<void> {
  const discard = api?.discardOperation;
  if (!discard) return;
  const operationId = String(s.meta?.operationId);
  const done = await notifStore.runWithToast("Discard failed", () => discard(operationId));
  if (done) notifStore.remove(s.id);
}

async function dismiss(s: NotificationSession): Promise<void> {
  if (isSourceOwnedDecision(s) || s.meta?.companionQuestion) return;
  const event = s.events[0];
  if (!event) return;
  const expectedAlertId = event.sourceAlertId?.startsWith("legacy:") ? undefined : event.sourceAlertId;
  if (s.state === "waiting" && ["terminal", "task", "rate-limit"].includes(s.category)) {
    let matched = false;
    const cleared = await notifStore.runWithToast("Clear notification failed", async () => {
      matched = await notifStore.clearOnBackend(s.meta?.alertSessionId || s.viewId || s.id, {
        dismissed: true,
        expectedAlertId,
      });
    });
    if (!cleared || !matched) return;
  }
  if (notifStore.sessions.find((session) => session.id === s.id)?.events[0]?.id === event.id) {
    notifStore.setState(s.id, "resolved");
  }
}

function snooze(s: NotificationSession, minutes = 10): void {
  notifStore.snooze(s.id, minutes * 60_000);
}

function onSnoozeDurationChange(s: NotificationSession, event: Event): void {
  const minutes = Number((event.target as HTMLSelectElement).value);
  if (minutes === 30 || minutes === 60) snooze(s, minutes);
}

function onClickSession(s: NotificationSession): void {
  jump(s);
}

function acknowledge(s: NotificationSession): void {
  notifStore.setState(s.id, "resolved");
}

function onKeydown(ev: KeyboardEvent): void {
  if (ev.defaultPrevented) return;
  if (ev.key === "Escape") {
    // When pinned, Esc is a no-op — user expects the dock to stay put.
    if (notifStore.pinned) return;
    ev.preventDefault();
    notifStore.closePanel();
    nextTick(() => {
      const opener = panelOpener?.isConnected && panelOpener !== document.body ? panelOpener : null;
      const bell = Array.from(document.querySelectorAll<HTMLElement>('[data-role="notification-bell"]')).find(
        (el) => el.getClientRects().length,
      );
      (opener || bell)?.focus({ preventScroll: true });
    });
    return;
  }
  if (activeTab.value !== "alerts" || ev.altKey || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
  // The notes under the alerts are teleported into this panel, so their typing bubbles here.
  if (isTextEntryTarget(ev.target)) return;
  const target = ev.target;
  if (!(target instanceof Element)) return;
  const row = target.closest<HTMLElement>("[data-notification-session]");
  if (!row && target !== panelRef.value) return;
  if ((ev.key === "Enter" || ev.key === " ") && target.closest("button, a, summary, [role='button']")) return;
  const list = allVisible.value;
  const index = row ? list.findIndex((s) => s.id === row.dataset.notificationSession) : selectedIndex.value;
  const current = list[index];
  if (!current) return;
  switch (ev.key) {
    case "j":
    case "ArrowDown":
      focusNotification(list[Math.min(list.length - 1, index + 1)].id);
      break;
    case "k":
    case "ArrowUp":
      focusNotification(list[Math.max(0, index - 1)].id);
      break;
    case "Home":
      focusNotification(list[0].id);
      break;
    case "End":
      focusNotification(list[list.length - 1].id);
      break;
    case "Enter":
      if (isNotificationSnoozed(current)) return;
      if (!ev.repeat) jump(current);
      break;
    case "d":
      if (isNotificationSnoozed(current) || !needsNotificationAttention(current) || isSourceOwnedDecision(current))
        return;
      selectedIndex.value = index;
      if (!ev.repeat) dismiss(current);
      break;
    case "s":
      if (isNotificationSnoozed(current) || !needsNotificationAttention(current) || current.category === "sandbox")
        return;
      selectedIndex.value = index;
      if (!ev.repeat) snooze(current);
      break;
    default:
      return;
  }
  ev.preventDefault();
}

useDismissable(() => notifStore.panelOpen && !notifStore.pinned, panelRef, {
  onDismiss: () => notifStore.closePanel(),
  eventName: "pointerdown",
  // The bell and the running-agent chip are openers living outside the panel:
  // their own click already decides what the panel should do, so the outside-
  // click dismiss must not fire first and close what they are about to open.
  ignoreSelector:
    "[data-role='notification-bell'], [data-role='agent-run-chip'], .notification-toast, .persistent-toast",
});

// Close the narrow-panel tab dropdown on any pointer-down outside it. Runs
// independently of the panel dismissable above: a click on the panel body
// closes just the menu; a click outside the whole panel closes both.
useDismissable(tabMenuOpen, tabMenuRef, {
  onDismiss: () => (tabMenuOpen.value = false),
  eventName: "pointerdown",
});
</script>
