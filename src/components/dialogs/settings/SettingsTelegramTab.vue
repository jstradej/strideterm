<template>
  <div class="telegram-tab">
    <p class="telegram-tab__intro">
      Forward strIDEterm alerts to a Telegram bot and handle replies to trigger actions (start a task, open a PR
      review). Automatic alert forwarding can be disabled per connection while polling and chat commands stay active. No
      public URL needed — the bot uses long-polling.
    </p>
    <ol
      class="telegram-tab__steps"
      title="Three-step setup. Send /start to your bot in Telegram, paste the bot token here, click Detect."
    >
      <li>Talk to <strong>@BotFather</strong> in Telegram → <code>/newbot</code> → copy the token.</li>
      <li>Send <code>/start</code> (or any message) to your new bot from your Telegram account.</li>
      <li>Paste the token below and click <strong>🔍 Detect chat</strong>. The chat ID is filled in automatically.</li>
    </ol>

    <!-- Connection list -->
    <div v-if="connections.length > 0" class="connection-list">
      <div
        v-for="conn in connections"
        :key="conn.id"
        class="connection-item"
        :class="{ 'connection-item--active': editingId === conn.id }"
      >
        <button
          type="button"
          class="connection-item__header"
          :aria-expanded="editingId === conn.id"
          :disabled="busy"
          :title="`Click to expand and edit Telegram connection “${conn.label || conn.chatId}”. Polling status: ${
            conn.enabled ? 'enabled' : 'disabled'
          }.`"
          @click="toggleEdit(conn.id)"
        >
          <span
            class="connection-item__label"
            :title="
              conn.label ? `Connection label: ${conn.label}` : 'No label set — using chat ID as the display name.'
            "
            >{{ conn.label || conn.chatId }}</span
          >
          <span
            class="connection-item__meta settings-code"
            title="Telegram chat ID this bot delivers notifications to. Negative values denote group chats."
            >chat&nbsp;{{ conn.chatId }}</span
          >
          <span
            class="connection-item__badge"
            :class="conn.enabled ? 'badge--ok' : 'badge--off'"
            :title="
              conn.enabled
                ? 'Long-polling is active for this connection, so Telegram commands and replies are available.'
                : 'Polling is paused for this connection, so Telegram commands and replies are unavailable.'
            "
            >{{ conn.enabled ? "enabled" : "disabled" }}</span
          >
          <span
            v-if="(props.profiles || []).length > 1 && !conn.profileId"
            class="connection-item__badge badge--global"
            title="Global delivery — this connection receives alerts from every profile. The profile name is included in each Telegram message so you can tell at a glance where the alert came from. Bind to a specific profile to filter."
            >global</span
          >
          <span
            class="connection-item__chevron"
            :title="
              editingId === conn.id
                ? 'Collapse this connection — close the inline editor and return to the connection list view.'
                : 'Expand this connection to edit its bot token, chat ID, poll interval, notification forwarding, and alert filter.'
            "
            ><span
              :class="[
                'disclosure-chevron',
                'disclosure-chevron--down',
                editingId === conn.id && 'disclosure-chevron--open',
              ]"
              aria-hidden="true"
          /></span>
        </button>
        <div v-if="editingId === conn.id" class="connection-form">
          <ConnectionForm
            :draft="editDraft"
            :busy="busy"
            :error="errorMessage"
            :verification="verification || undefined"
            :detected-chats="detectedChats"
            :detect-info="detectInfoMessage"
            :is-edit="true"
            :preferences-editable="canEditPreferences"
            :legacy-manual-save="manualPreferenceSave"
            :show-submit="hasManualPreferenceChanges || identityChanged"
            :profile-options="profileOptions"
            @test="testConnection(editDraft)"
            @detect="detectChats(editDraft)"
            @pick-chat="(c: DetectedChat) => pickDetectedChat(editDraft, c)"
            @save="saveExistingConnection(editDraft)"
            @delete="deleteConnection(conn.id)"
          />
        </div>
      </div>
    </div>

    <div v-if="!showAddForm" class="telegram-tab__actions">
      <button
        type="button"
        class="button button--ghost"
        title="Add a new Telegram bot connection. You will need a bot token from @BotFather and the target chat ID."
        @click="openAddForm"
      >
        + Add connection
      </button>
    </div>

    <!-- Add form -->
    <div v-if="showAddForm" class="connection-form connection-form--add">
      <h2 class="settings-section-heading">New Telegram connection</h2>
      <ConnectionForm
        :draft="addDraft"
        :busy="busy"
        :error="errorMessage"
        :verification="verification || undefined"
        :detected-chats="detectedChats"
        :detect-info="detectInfoMessage"
        :is-edit="false"
        :profile-options="profileOptions"
        @test="testConnection(addDraft)"
        @detect="detectChats(addDraft)"
        @pick-chat="(c: DetectedChat) => pickDetectedChat(addDraft, c)"
        @save="saveConnection(addDraft)"
        @cancel="cancelAdd"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, inject, watch, computed, onMounted } from "vue";
import { apiKey } from "../../../types/keys.js";
import type { Transport } from "../../../transport.js";
import { useAppStore } from "../../../stores/app.js";
import { confirmDiscardConnection } from "./confirm-discard-connection.js";
import { useSettingsAutosave } from "../../../composables/useSettingsAutosave.js";

interface TelegramConnection {
  id: string;
  label: string;
  botTokenRef: string;
  chatId: string;
  enabled: boolean;
  notificationsEnabled?: boolean;
  pollSeconds: number;
  profileId?: string;
  forwardKinds: string[];
}

interface ProfileOption {
  id: string;
  name: string;
  color?: string;
}

interface TelegramSettings {
  enabled?: boolean;
  defaultPollSeconds?: number;
  connections?: TelegramConnection[];
}

interface Props {
  editConnectionId?: string;
  telegramSettings?: TelegramSettings | null;
  profiles?: ProfileOption[];
}

const props = withDefaults(defineProps<Props>(), {
  telegramSettings: null,
  profiles: () => [],
});

const api = inject<Transport>(apiKey);
const appStore = useAppStore();

interface TelegramPreferences {
  label: string;
  enabled: boolean;
  notificationsEnabled: boolean;
  pollSeconds: number;
  profileId: string;
  forwardKinds: string[];
}

const canAutosavePreferences = computed(
  () =>
    typeof api?.updateTelegramPreferences === "function" &&
    (!appStore.isRemoteTransport || appStore.payload?.meta?.capabilities?.telegramPreferencesAutosave === true),
);
const manualPreferenceSave = computed(() => !canAutosavePreferences.value && Boolean(api?.saveTelegramConnection));
const canEditPreferences = computed(() => canAutosavePreferences.value || manualPreferenceSave.value);

const connections = ref<TelegramConnection[]>([...(props.telegramSettings?.connections || [])]);
const profileOptions = ref<ProfileOption[]>([...(props.profiles || [])]);
const editingId = ref<string | null>(null);
const showAddForm = ref(false);
const busy = ref(false);
const errorMessage = ref("");
const verification = ref<{ ok: boolean; botName?: string; chatTitle?: string } | null>(null);

interface DetectedChat {
  chatId: string;
  title: string;
  type: string;
  lastFromUser: string;
  lastText: string;
}
const detectedChats = ref<DetectedChat[]>([]);
const detectInfoMessage = ref<string>("");

function makeBlankDraft() {
  return reactive({
    id: "",
    label: "",
    botToken: "",
    chatId: "",
    enabled: true,
    notificationsEnabled: true,
    pollSeconds: props.telegramSettings?.defaultPollSeconds ?? 5,
    profileId: "",
    forwardKinds: ["*", "automation"] as string[],
  });
}

const addDraft = makeBlankDraft();
let initialAddDraft = JSON.stringify(addDraft);
const initialChatId = ref("");
const editDraft = makeBlankDraft();
const identityChanged = computed(() => editDraft.botToken !== "" || editDraft.chatId !== initialChatId.value);
const autosaveActive = ref(false);
const editBaseline = ref<TelegramPreferences | null>(null);

function readDraftPreferences(): TelegramPreferences {
  return {
    label: editDraft.label,
    enabled: Boolean(editDraft.enabled),
    notificationsEnabled: editDraft.notificationsEnabled !== false,
    pollSeconds: Number(editDraft.pollSeconds),
    profileId: editDraft.profileId || "",
    forwardKinds: [...editDraft.forwardKinds],
  };
}

function savedPreferences(id: string): TelegramPreferences | undefined {
  const saved = connections.value.find((connection) => connection.id === id);
  return saved
    ? {
        label: saved.label,
        enabled: saved.enabled,
        notificationsEnabled: saved.notificationsEnabled !== false,
        pollSeconds: saved.pollSeconds,
        profileId: saved.profileId || "",
        forwardKinds: [...saved.forwardKinds],
      }
    : undefined;
}

function readEditPreferences(): TelegramPreferences {
  return autosaveActive.value ? readDraftPreferences() : (editBaseline.value ?? readDraftPreferences());
}

const hasManualPreferenceChanges = computed(() => {
  if (!editingId.value || autosaveActive.value || canAutosavePreferences.value) return false;
  return JSON.stringify(readDraftPreferences()) !== JSON.stringify(editBaseline.value);
});

const preferencesSave = useSettingsAutosave<TelegramPreferences>(
  readEditPreferences,
  async (next, previous) => {
    const changed: Partial<TelegramPreferences> = {};
    if (next.label !== previous.label) changed.label = next.label;
    if (next.enabled !== previous.enabled) changed.enabled = next.enabled;
    if (next.notificationsEnabled !== previous.notificationsEnabled) {
      changed.notificationsEnabled = next.notificationsEnabled;
    }
    if (next.pollSeconds !== previous.pollSeconds) changed.pollSeconds = next.pollSeconds;
    if (next.profileId !== previous.profileId) changed.profileId = next.profileId;
    if (JSON.stringify(next.forwardKinds) !== JSON.stringify(previous.forwardKinds)) {
      changed.forwardKinds = [...next.forwardKinds];
    }
    if (Object.keys(changed).length === 0) return;
    if (!api?.updateTelegramPreferences) throw new Error("This host cannot save Telegram preferences automatically.");
    const response: unknown = await api.updateTelegramPreferences({ id: editDraft.id, ...changed });
    const payload =
      response && typeof response === "object" && "payload" in response
        ? (response as { payload?: unknown }).payload
        : undefined;
    const fresh =
      extractConnectionsFromPayload(payload) ?? extractConnectionsFromPayload(await api?.refreshTelegram?.());
    if (fresh) {
      if (appStore.isRemoteTransport && fresh.length === 0) {
        // Remote payloads intentionally omit Telegram rows. Keep any row this
        // authorized legacy editor already had, and reflect the acknowledged
        // preference patch locally until a real state broadcast updates it.
        const existing = connections.value.find((connection) => connection.id === editDraft.id);
        if (existing) Object.assign(existing, next, { forwardKinds: [...next.forwardKinds] });
      } else {
        connections.value = fresh;
      }
    }
  },
  {
    validate: (next) =>
      !Number.isInteger(next.pollSeconds) || next.pollSeconds < 1 || next.pollSeconds > 3600
        ? "Polling interval must be between 1 and 3600 seconds."
        : undefined,
  },
);

watch(
  () => props.telegramSettings?.connections,
  (val) => {
    connections.value = [...(val || [])];
  },
);

watch(
  () => props.profiles,
  (val) => {
    profileOptions.value = [...(val || [])];
  },
);

async function requestClose(): Promise<boolean> {
  if (busy.value) return false;
  const changed = showAddForm.value
    ? JSON.stringify(addDraft) !== initialAddDraft
    : editingId.value && (hasManualPreferenceChanges.value || identityChanged.value);
  return !changed || confirmDiscardConnection("Telegram connection");
}
function backFromEditor() {
  if (editingId.value) {
    void toggleEdit(editingId.value);
    return true;
  }
  if (!showAddForm.value) return false;
  void requestClose().then((leave) => {
    if (leave) cancelAdd();
  });
  return true;
}
defineExpose({ requestClose, backFromEditor });

onMounted(() => {
  if (props.editConnectionId) void toggleEdit(props.editConnectionId);
});

async function toggleEdit(id: string) {
  if (!(await requestClose())) return;
  detectedChats.value = [];
  detectInfoMessage.value = "";
  if (editingId.value === id) {
    if (!(await preferencesSave.flush())) return;
    preferencesSave.adopt(() => {
      autosaveActive.value = false;
      editingId.value = null;
    });
    return;
  }
  if (editingId.value && !(await preferencesSave.flush())) return;
  showAddForm.value = false;
  errorMessage.value = "";
  verification.value = null;
  const conn = connections.value.find((c) => c.id === id);
  if (!conn) return;
  preferencesSave.adopt(() => {
    editDraft.id = conn.id;
    editDraft.label = conn.label;
    editDraft.botToken = "";
    editDraft.chatId = conn.chatId;
    initialChatId.value = conn.chatId;
    editDraft.enabled = conn.enabled;
    editDraft.notificationsEnabled = conn.notificationsEnabled !== false;
    editDraft.pollSeconds = conn.pollSeconds;
    editDraft.profileId = conn.profileId || "";
    editDraft.forwardKinds = [...conn.forwardKinds];
    editBaseline.value = savedPreferences(conn.id) ?? null;
    autosaveActive.value = canAutosavePreferences.value;
  });
  editingId.value = id;
}

async function openAddForm() {
  if (!(await requestClose())) return;
  if (editingId.value && !(await preferencesSave.flush())) return;
  preferencesSave.adopt(() => {
    autosaveActive.value = false;
    editingId.value = null;
  });
  preferencesSave.dismissSaved();
  errorMessage.value = "";
  verification.value = null;
  detectedChats.value = [];
  detectInfoMessage.value = "";
  Object.assign(addDraft, makeBlankDraft());
  initialAddDraft = JSON.stringify(addDraft);
  showAddForm.value = true;
}

function cancelAdd() {
  showAddForm.value = false;
  errorMessage.value = "";
  verification.value = null;
  detectedChats.value = [];
  detectInfoMessage.value = "";
}

type Draft = {
  id: string;
  label: string;
  botToken: string;
  chatId: string;
  enabled: boolean;
  notificationsEnabled?: boolean;
  pollSeconds: number;
  profileId?: string;
  forwardKinds: string[];
};

async function detectChats(draft: Draft) {
  busy.value = true;
  errorMessage.value = "";
  verification.value = null;
  detectedChats.value = [];
  detectInfoMessage.value = "";
  try {
    // Plain primitives only — defensive against Vue reactive proxies.
    const raw = (await api?.detectTelegramChats?.({
      id: String(draft.id || ""),
      botToken: String(draft.botToken || ""),
    })) as { botUsername?: string; chats?: DetectedChat[] } | null;
    if (!raw) {
      throw new Error("Empty response from runtime.");
    }
    const chats = Array.isArray(raw.chats) ? raw.chats : [];
    if (chats.length === 0) {
      detectInfoMessage.value = `Bot @${
        raw.botUsername || "?"
      } is reachable, but I don't see any messages yet. In Telegram, open @${
        raw.botUsername || "your bot"
      } and send /start (or any message), then click Detect again.`;
      return;
    }
    if (chats.length === 1) {
      const c = chats[0];
      draft.chatId = c.chatId;
      if (!draft.label) {
        draft.label = c.title || `@${raw.botUsername || ""}`.trim();
      }
      detectInfoMessage.value = `Found chat “${c.title}” (id ${c.chatId}). Verify the connection to finish.`;
      return;
    }
    // Multiple chats — show selector
    detectedChats.value = chats;
    detectInfoMessage.value = `Found ${chats.length} chats with recent messages. Pick the one you want.`;
  } catch (err) {
    errorMessage.value = (err as Error)?.message || "Detect failed.";
  } finally {
    busy.value = false;
  }
}

function pickDetectedChat(draft: Draft, chat: DetectedChat) {
  draft.chatId = chat.chatId;
  if (!draft.label) draft.label = chat.title;
  detectedChats.value = [];
  detectInfoMessage.value = `Picked chat “${chat.title}” (id ${chat.chatId}).`;
}

async function testConnection(draft: Draft) {
  busy.value = true;
  errorMessage.value = "";
  verification.value = null;
  try {
    // Backend may return either { ok, botName, chatTitle } (current) or the
    // older { botUsername, chatTitle } shape — normalise here so the UI does
    // not silently render a successful verification as "✗ Failed".
    // Pass primitives only (avoid Vue reactive proxies tripping IPC clone).
    const raw = (await api?.verifyTelegramConnection?.({
      id: String(draft.id || ""),
      label: String(draft.label || ""),
      botToken: String(draft.botToken || ""),
      chatId: String(draft.chatId || ""),
    })) as Record<string, unknown> | null;
    if (!raw) {
      throw new Error("Empty response from runtime.");
    }
    const botName = (raw.botName as string) || (raw.botUsername as string) || "";
    const chatTitle = (raw.chatTitle as string) || draft.chatId;
    // The backend throws on failure, so reaching here means success unless
    // the payload explicitly says ok:false.
    const ok = raw.ok !== false;
    verification.value = { ok, botName, chatTitle };
  } catch (err) {
    errorMessage.value = (err as Error)?.message || "Telegram connection test failed.";
    verification.value = { ok: false };
  } finally {
    busy.value = false;
  }
}

function extractConnectionsFromPayload(payload: unknown): TelegramConnection[] | null {
  if (!payload || typeof payload !== "object") return null;
  // Backend returns the full payload after save/delete/refresh. The list is
  // under appState.settings.integrations.telegram.connections.
  const p = payload as { appState?: { settings?: { integrations?: { telegram?: { connections?: unknown } } } } };
  const list = p.appState?.settings?.integrations?.telegram?.connections;
  if (!Array.isArray(list)) return null;
  return list as TelegramConnection[];
}

async function saveConnection(draft: Draft) {
  busy.value = true;
  errorMessage.value = "";
  try {
    // Unwrap reactive Proxies before crossing the IPC boundary. Electron's
    // structured-clone (v8) refuses Vue's reactive() proxy and rejects with
    // "An object could not be cloned" — taking a fresh copy here makes the
    // payload plain JS.
    const result = (await api?.saveTelegramConnection?.({
      id: draft.id || undefined,
      label: draft.label || undefined,
      botToken: draft.botToken || undefined,
      chatId: draft.chatId || undefined,
      enabled: Boolean(draft.enabled),
      notificationsEnabled: draft.notificationsEnabled !== false,
      pollSeconds: Number(draft.pollSeconds),
      profileId: draft.profileId || undefined,
      forwardKinds: Array.isArray(draft.forwardKinds) ? [...draft.forwardKinds] : [],
    })) as { payload?: unknown } | undefined;

    // Reconcile the connection row with the host's current state after saving.
    const fresh =
      extractConnectionsFromPayload(result?.payload) ?? extractConnectionsFromPayload(await api?.refreshTelegram?.());
    if (fresh) {
      connections.value = fresh;
    }

    if (draft.id) {
      preferencesSave.adopt(() => {
        autosaveActive.value = false;
        editBaseline.value = savedPreferences(draft.id) ?? readDraftPreferences();
      });
    }

    showAddForm.value = false;
    editingId.value = null;
    verification.value = null;
    detectedChats.value = [];
    detectInfoMessage.value = "";
  } catch (err) {
    errorMessage.value = (err as Error)?.message || "Failed to save Telegram connection.";
  } finally {
    busy.value = false;
  }
}

async function saveExistingConnection(draft: Draft) {
  if (!(await preferencesSave.flush())) return;
  await saveConnection(draft);
}

async function deleteConnection(id: string) {
  if (editingId.value === id && autosaveActive.value && !(await preferencesSave.flush())) return;
  const confirmed = await appStore.confirmInApp({
    title: "Delete Telegram connection?",
    message: "This Telegram connection will be removed.",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed) return;
  busy.value = true;
  errorMessage.value = "";
  try {
    const result = await api?.deleteTelegramConnection?.(id);
    editingId.value = null;
    // Local optimistic update first, then reconcile with backend payload.
    connections.value = connections.value.filter((c) => c.id !== id);
    const fresh =
      extractConnectionsFromPayload(result) ?? extractConnectionsFromPayload(await api?.refreshTelegram?.());
    if (fresh) {
      connections.value = fresh;
    }
  } catch (err) {
    errorMessage.value = (err as Error)?.message || "Failed to delete Telegram connection.";
  } finally {
    busy.value = false;
  }
}
</script>

<!-- Inline sub-component to avoid repetition between add / edit forms -->
<script lang="ts">
import { defineComponent, h } from "vue";
import CustomSelect from "../../common/CustomSelect.vue";

/**
 * Alert kinds a connection can be filtered to.
 *
 * The list is the editor for `forwardKinds`, which the form has always
 * round-tripped but never let anyone change — so the split of `waiting` into
 * `waiting` + `question`, and the new `auto_approved`, were backend-only
 * capabilities with no way to reach them. Order and wording follow the
 * message icons in telegram-manager.
 */
export const TELEGRAM_FORWARD_KINDS: ReadonlyArray<{ value: string; label: string; hint: string }> = [
  { value: "waiting", label: "⏳ Waiting", hint: "The agent is idle at its prompt, waiting to be told what to do." },
  {
    value: "question",
    label: "❓ Question",
    hint: "The agent is blocked on a permission prompt, an elicitation, or a direct question.",
  },
  { value: "completed", label: "✅ Completed", hint: "A command or an agent turn finished." },
  {
    value: "auto_approved",
    label: "🔓 Approval sent",
    hint: "strIDEterm answered a permission prompt on your behalf (auto-approve).",
  },
  { value: "subagent_done", label: "🤖 Subagent done", hint: "A sub-agent finished inside a turn." },
  { value: "review", label: "🔍 Review", hint: "Pull-request review activity." },
  { value: "pipeline", label: "🔧 Pipeline", hint: "CI / pipeline state changes." },
  { value: "automation", label: "🤖 Automation", hint: "An automation run finished." },
  { value: "error", label: "❌ Error", hint: "Something failed." },
];

export const ConnectionForm = defineComponent({
  name: "ConnectionForm",
  props: {
    draft: { type: Object, required: true },
    busy: { type: Boolean, default: false },
    error: { type: String, default: "" },
    verification: { type: Object, default: null },
    detectedChats: { type: Array as () => Array<Record<string, string>>, default: () => [] },
    detectInfo: { type: String, default: "" },
    isEdit: { type: Boolean, default: false },
    preferencesEditable: { type: Boolean, default: true },
    showSubmit: { type: Boolean, default: true },
    legacyManualSave: { type: Boolean, default: false },
    profileOptions: { type: Array as () => Array<{ id: string; name: string; color?: string }>, default: () => [] },
  },
  emits: ["test", "save", "cancel", "delete", "detect", "pickChat"],
  setup(props, { emit }) {
    return () => {
      const d = props.draft as Record<string, unknown>;
      return h("div", { class: "connection-form__fields" }, [
        h("div", { class: "form-row-2" }, [
          h(
            "label",
            {
              class: "form-label",
              title:
                "Friendly name shown in the connection list and the Notifications panel. Purely cosmetic — does not affect delivery.",
            },
            [
              h("span", "Label"),
              h("input", {
                value: d.label,
                class: "settings-input",
                disabled: props.isEdit && !props.preferencesEditable,
                placeholder: "My Telegram bot",
                maxlength: 60,
                title: "Friendly name for this Telegram connection (e.g. “Personal bot”, “Team alerts”).",
                onInput: (e: Event) => {
                  d.label = (e.target as HTMLInputElement).value;
                },
              }),
            ],
          ),
          h(
            "label",
            {
              class: "form-label",
              title:
                "How often the bot long-polls Telegram for replies and button presses. Lower = faster reaction; higher = fewer requests. Range 1–3600 s, default 5 s.",
            },
            [
              h("span", "Poll (seconds)"),
              h("input", {
                value: d.pollSeconds,
                type: "number",
                disabled: props.isEdit && !props.preferencesEditable,
                min: 1,
                max: 3600,
                class: "settings-input",
                title: "Polling interval in seconds. Telegram still uses long-polling internally; this gates the loop.",
                onInput: (e: Event) => {
                  d.pollSeconds = Number((e.target as HTMLInputElement).value);
                },
              }),
            ],
          ),
          h(
            "label",
            {
              class: "form-label",
              title:
                "Which profile's alerts this bot delivers. Leave on 'All profiles' for one global bot that sees everything (profile name appears in each message). Bind to a specific profile only if you run multiple separate bots.",
            },
            [
              h("span", "Profile"),
              h(CustomSelect, {
                modelValue: String(d.profileId || ""),
                disabled: props.isEdit && !props.preferencesEditable,
                ariaLabel: "Profile",
                title:
                  "Global = receive alerts from every profile (default, recommended for one bot). Specific profile = strict isolation, alerts from other profiles never reach this chat.",
                options: [
                  { value: "", label: "All profiles (global)" },
                  ...props.profileOptions.map((profile) => ({ value: profile.id, label: profile.name || profile.id })),
                ],
                "onUpdate:modelValue": (value: string | number) => {
                  d.profileId = String(value);
                },
              }),
            ],
          ),
        ]),
        h(
          "label",
          {
            class: "form-label",
            title:
              "Bot token from @BotFather (format: 12345:ABC-DEF…). Stored encrypted in the OS credential store. Leave empty when editing to keep the current token.",
          },
          [
            h("span", props.isEdit ? "Bot token (leave empty to keep current)" : "Bot token"),
            h("input", {
              value: d.botToken,
              type: "password",
              class: "settings-input",
              placeholder: "1234567890:ABC-...",
              maxlength: 200,
              title: "Paste the bot token from @BotFather here. Hidden after save; never written to disk in plaintext.",
              onInput: (e: Event) => {
                d.botToken = (e.target as HTMLInputElement).value;
              },
            }),
            h("small", { class: "help-text" }, "Get it from @BotFather on Telegram."),
          ],
        ),
        h(
          "label",
          {
            class: "form-label",
            title:
              "Telegram chat ID where notifications are delivered. Personal chat IDs are positive numbers; group/channel IDs start with -100. Click “Detect chat” to auto-fill from your bot's recent messages.",
          },
          [
            h("span", "Chat ID"),
            h("div", { class: "form-row-with-button" }, [
              h("input", {
                value: d.chatId,
                class: "settings-input",
                placeholder: "Auto-fill via Detect, or type manually",
                maxlength: 40,
                title: "Numeric chat ID (positive for DMs, -100… for groups/channels). Required.",
                onInput: (e: Event) => {
                  d.chatId = (e.target as HTMLInputElement).value;
                },
              }),
              h(
                "button",
                {
                  type: "button",
                  class: ["button", "button--ghost", "form-detect-btn", props.busy && "button--busy"],
                  disabled: props.busy || !d.botToken,
                  title: !d.botToken
                    ? "Enter the bot token first; Detect needs it to query Telegram."
                    : "Ask Telegram for chats where the bot has recent messages and auto-fill the chat ID. In Telegram, send /start to your bot first if no chat is detected.",
                  onClick: () => emit("detect"),
                },
                props.busy ? "Detecting…" : "🔍 Detect chat",
              ),
            ]),
            h(
              "small",
              { class: "help-text" },
              "Easiest path: enter the token above, send /start to your bot in Telegram, then click Detect.",
            ),
            // Detection info / multi-chat picker
            props.detectInfo ? h("p", { class: "detect-info" }, props.detectInfo) : null,
            props.detectedChats && props.detectedChats.length > 1
              ? h(
                  "div",
                  { class: "detect-list" },
                  props.detectedChats.map((c) =>
                    h(
                      "button",
                      {
                        type: "button",
                        class: "detect-list__item",
                        title: `Pick this chat — chat ID ${c.chatId}, type ${c.type}.`,
                        onClick: () => emit("pickChat", c),
                      },
                      [
                        h("strong", { class: "detect-list__title" }, String(c.title || c.chatId)),
                        h("span", { class: "detect-list__meta" }, ` · ${c.type} · ${c.chatId}`),
                        c.lastText ? h("p", { class: "detect-list__msg" }, `"${c.lastText}"`) : null,
                      ],
                    ),
                  ),
                )
              : null,
          ],
        ),
        h(
          "div",
          {
            class: "form-label",
            title:
              "Choose which alerts this bot delivers. With nothing ticked it forwards standard kinds; automation runs require an explicit opt-in.",
          },
          [
            h("span", "Forward filter"),
            h(
              "div",
              { class: "forward-kinds" },
              TELEGRAM_FORWARD_KINDS.map((kind) =>
                h("label", { class: "forward-kinds__item", title: kind.hint, key: kind.value }, [
                  h("input", {
                    type: "checkbox",
                    checked:
                      Array.isArray(d.forwardKinds) &&
                      ((d.forwardKinds as string[]).includes(kind.value) ||
                        ((d.forwardKinds as string[]).includes("*") && kind.value !== "automation")),
                    disabled: d.notificationsEnabled === false || (props.isEdit && !props.preferencesEditable),
                    onChange: (e: Event) => {
                      const on = (e.target as HTMLInputElement).checked;
                      let current = Array.isArray(d.forwardKinds) ? [...(d.forwardKinds as string[])] : [];
                      if (on && kind.value === "automation" && current.length === 0) {
                        d.forwardKinds = ["*", "automation"];
                        return;
                      }
                      if (current.includes("*"))
                        current = TELEGRAM_FORWARD_KINDS.filter(
                          (item) => item.value !== "automation" || current.includes("automation"),
                        ).map((item) => item.value);
                      d.forwardKinds = on
                        ? current.includes(kind.value)
                          ? current
                          : [...current, kind.value]
                        : current.filter((entry) => entry !== kind.value);
                    },
                  }),
                  h("span", kind.label),
                ]),
              ),
            ),
            h(
              "small",
              { class: "help-text" },
              d.notificationsEnabled === false
                ? "Automatic notifications are off. Your selected filter will apply when forwarding is enabled."
                : Array.isArray(d.forwardKinds) && (d.forwardKinds as string[]).length > 0
                  ? "Only the ticked kinds are delivered. Untick everything to receive the standard kinds."
                  : "Nothing ticked = standard kinds are delivered. Tick Automation to receive automation runs.",
            ),
          ],
        ),
        h(
          "label",
          {
            class: "form-label form-label--inline",
            title:
              "When checked, strIDEterm polls Telegram so incoming commands, replies, and button presses continue to work. This is separate from automatic alert forwarding.",
          },
          [
            h("input", {
              checked: d.enabled,
              type: "checkbox",
              disabled: props.isEdit && !props.preferencesEditable,
              title: "Toggle polling for this connection without losing its settings.",
              onChange: (e: Event) => {
                d.enabled = (e.target as HTMLInputElement).checked;
              },
            }),
            h("span", "Enable polling for this connection"),
          ],
        ),
        h("div", { class: "form-label" }, [
          h(
            "label",
            {
              class: "form-label form-label--inline",
              title:
                "Turn off only automatic strIDEterm alert messages for this connection. Polling, incoming commands, and their replies remain active; native and mobile notifications are unaffected.",
            },
            [
              h("input", {
                checked: d.notificationsEnabled !== false,
                type: "checkbox",
                disabled: props.isEdit && !props.preferencesEditable,
                title: "Control automatic alert forwarding independently from polling.",
                onChange: (e: Event) => {
                  d.notificationsEnabled = (e.target as HTMLInputElement).checked;
                },
              }),
              h("span", "Forward automatic notifications to this chat"),
            ],
          ),
          h(
            "small",
            { class: "help-text" },
            "When off, Telegram commands and their replies still work. This does not change native or mobile notifications.",
          ),
        ]),
        props.error ? h("p", { class: "form-error", role: "alert" }, props.error) : null,
        props.isEdit && props.preferencesEditable && !props.legacyManualSave
          ? h(
              "p",
              { class: "help-text" },
              "Preferences save automatically. Changing the bot token or chat ID requires verification and sends a test message.",
            )
          : null,
        props.isEdit && !props.preferencesEditable
          ? h(
              "small",
              { class: "help-text", "data-testid": "telegram-preferences-unsupported" },
              "This host cannot save Telegram preferences separately. These controls are read-only.",
            )
          : null,
        props.isEdit && props.legacyManualSave
          ? h(
              "small",
              { class: "help-text", "data-testid": "telegram-preferences-manual-save" },
              "Changes on this host save only when you click “Verify and save connection”; that sends a test message.",
            )
          : null,
        props.verification
          ? h(
              "div",
              {
                class: "form-verify",
                title: props.verification.ok
                  ? "Telegram bot reachable and able to send to the configured chat. Look for the test message in your Telegram client."
                  : "Verification failed — check the bot token, chat ID, and that you have sent /start to the bot at least once.",
              },
              [
                h("strong", props.verification.ok ? "✓ Connected" : "✗ Failed"),
                props.verification.botName
                  ? h("span", { class: "form-verify__name" }, ` — @${props.verification.botName}`)
                  : null,
                props.verification.ok && props.verification.chatTitle
                  ? h("span", { class: "form-verify__name" }, ` · chat ${props.verification.chatTitle}`)
                  : null,
              ],
            )
          : null,
        h("div", { class: "form-actions" }, [
          !props.isEdit
            ? h(
                "button",
                {
                  type: "button",
                  class: "button button--ghost",
                  disabled: props.busy,
                  title: "Discard the new connection — nothing is saved.",
                  onClick: () => emit("cancel"),
                },
                "Cancel",
              )
            : null,
          h(
            "button",
            {
              type: "button",
              class: ["button", "button--ghost", props.busy && "button--busy"],
              disabled: props.busy,
              title:
                "Verify the bot token and that the bot can post into the configured chat. Sends one test message on success.",
              onClick: () => emit("test"),
            },
            props.busy ? "Testing…" : "Test connection",
          ),
          props.isEdit
            ? h(
                "button",
                {
                  type: "button",
                  class: "button button--ghost button--danger",
                  disabled: props.busy,
                  title:
                    "Permanently remove this connection. The encrypted bot token is wiped from the credential store.",
                  onClick: () => emit("delete"),
                },
                "Delete",
              )
            : null,
          props.showSubmit
            ? h(
                "button",
                {
                  type: "button",
                  class: ["button", props.busy && "button--busy"],
                  disabled: props.busy,
                  title:
                    "Verify the bot and chat, send a test message, and save connection changes. Use this for a new bot token or chat ID.",
                  onClick: () => emit("save"),
                },
                props.busy ? "Saving…" : props.isEdit ? "Verify and save connection" : "Verify and add connection",
              )
            : null,
        ]),
      ]);
    };
  },
});
</script>

<style scoped>
.telegram-tab {
  display: grid;
  gap: 16px;
}

.telegram-tab__intro {
  color: var(--muted);
  font-size: 13px;
  line-height: 1.5;
  margin: 0;
}

.telegram-tab__steps {
  margin: 0;
  padding: 10px 12px 10px 28px;
  background: rgba(var(--tint), 0.04);
  border-left: 3px solid var(--accent);
  border-radius: 4px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.6;
}

.telegram-tab__steps code {
  background: rgba(var(--tint), 0.08);
  padding: 1px 5px;
  border-radius: 3px;
  font-size: 11px;
}

.telegram-tab__steps strong {
  color: inherit;
}

.telegram-tab__actions {
  display: flex;
  gap: 8px;
}

.connection-list {
  display: grid;
  gap: 6px;
}

.connection-item {
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
}

.connection-item--active {
  border-color: var(--accent);
}

.connection-item__header {
  width: 100%;
  border: 0;
  color: inherit;
  font: inherit;
  text-align: left;
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  cursor: pointer;
  user-select: none;
  background: rgba(var(--tint), 0.02);
}

.connection-item__header:hover {
  background: rgba(var(--tint), 0.05);
}

.connection-item__label {
  overflow-wrap: anywhere;
  font-weight: 600;
  font-size: 13px;
  flex: 1;
}

.connection-item__meta {
  font-size: 12px;
  color: var(--muted);
}

.connection-item__chevron {
  display: inline-flex;
  color: var(--muted);
}

.connection-item__badge {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 10px;
}

.badge--ok {
  background: rgba(0, 200, 100, 0.15);
  color: #0c6;
}

.badge--off {
  background: rgba(var(--tint), 0.06);
  color: var(--muted);
}

.badge--warn {
  background: rgba(255, 180, 0, 0.18);
  color: #b07a00;
}

.badge--global {
  background: rgba(100, 160, 255, 0.16);
  color: #4a90e2;
}

.connection-form {
  padding: 12px;
  border-top: 1px solid var(--border);
}

.connection-form--add {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 14px;
}
</style>

<style>
/* Unscoped — used by the render-function ConnectionForm sub-component */
.connection-form__fields {
  display: grid;
  gap: 10px;
}

.connection-form__fields .form-row-2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
}
.connection-form__fields .form-label,
.connection-form__fields input {
  min-width: 0;
}
@media (max-width: 520px) {
  .connection-form__fields .form-row-2,
  .connection-form__fields .form-row-with-button {
    grid-template-columns: minmax(0, 1fr);
  }
}

.form-label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
}

.form-label > span:first-child {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
}

.form-label--inline {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.forward-kinds {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
}

.forward-kinds__item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  cursor: pointer;
}

.forward-kinds__item input[type="checkbox"] {
  width: auto;
  padding: 0;
  border: none;
  background: none;
  accent-color: var(--accent);
}

.form-label--inline input[type="checkbox"] {
  width: auto;
  padding: 0;
  border: none;
  background: none;
  accent-color: var(--accent);
  margin: 0;
}

.form-error {
  color: var(--danger);
  font-size: 13px;
  margin: 0;
}

.form-row-with-button {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 6px;
  align-items: stretch;
}

.form-detect-btn {
  white-space: nowrap;
}

.detect-info {
  font-size: 12px;
  color: var(--muted);
  margin: 0;
  padding: 6px 8px;
  background: rgba(var(--tint), 0.04);
  border-radius: 4px;
}

.detect-list {
  display: grid;
  gap: 4px;
  margin-top: 4px;
}

.detect-list__item {
  display: block;
  text-align: left;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 13px;
}

.detect-list__item:hover {
  border-color: var(--accent);
  background: rgba(var(--tint), 0.04);
}

.detect-list__title {
  font-weight: 600;
}

.detect-list__meta {
  font-size: 11px;
  color: var(--muted);
}

.detect-list__msg {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
  font-style: italic;
}

.form-verify {
  font-size: 13px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(0, 200, 100, 0.05);
}

.form-verify__name {
  color: var(--muted);
}

.form-actions {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
  flex-wrap: wrap;
}

.button--danger {
  color: var(--danger);
  border-color: var(--danger);
}

.button--danger:hover {
  background: rgba(255, 60, 60, 0.1);
}
</style>
