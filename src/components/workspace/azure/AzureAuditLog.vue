<template>
  <div class="azure-audit-log">
    <!-- Filters -->
    <div class="azure-audit-log__filters">
      <CustomSelect v-model="filterCategory" class="azure-audit-log__select" :options="filterCategoryOptions" />
      <CustomSelect v-model="filterSuccess" class="azure-audit-log__select" :options="filterSuccessOptions" />
      <CustomSelect v-model="filterSource" class="azure-audit-log__select" :options="filterSourceOptions" />
      <CustomSelect v-model="filterRange" class="azure-audit-log__select" :options="filterRangeOptions" />
      <input
        v-model="searchText"
        type="text"
        class="azure-audit-log__search"
        :placeholder="searchPlaceholder"
        @input="onSearchInput"
      />
      <button
        type="button"
        :class="['button', 'button--ghost', loading && 'button--busy']"
        :disabled="loading"
        @click="loadData"
      >
        {{ loading ? "Loading\u2026" : "Refresh" }}
      </button>
      <button
        type="button"
        class="button button--ghost"
        :disabled="loading || exporting || !entries.length"
        title="Download all matching entries as CSV (respects the current filters)."
        @click="exportLog('csv')"
      >
        ⬇ CSV
      </button>
      <button
        type="button"
        class="button button--ghost"
        :disabled="loading || exporting || !entries.length"
        title="Download all matching entries as JSON (respects the current filters)."
        @click="exportLog('json')"
      >
        ⬇ JSON
      </button>
    </div>

    <!-- Stats -->
    <div v-if="stats.total" class="azure-audit-log__stats">
      <span
        ><strong>{{ stats.total }}</strong> calls</span
      >
      <span class="azure-audit-log__stat-ok">{{ stats.successCount }} ok</span>
      <span v-if="stats.errorCount" class="azure-audit-log__stat-err">{{ stats.errorCount }} errors</span>
      <span>{{ stats.readCount }} read / {{ stats.writeCount }} write</span>
      <span v-if="stats.avgDurationMs">avg {{ stats.avgDurationMs }}ms</span>
    </div>

    <!-- Table -->
    <div v-if="entries.length" class="azure-audit-log__table-wrap">
      <table class="azure-audit-log__table">
        <colgroup>
          <col
            v-for="col in columns"
            :key="col.key"
            :style="{ width: col.width + 'px', minWidth: col.minWidth + 'px' }"
          />
        </colgroup>
        <thead>
          <tr>
            <th v-for="(col, ci) in columns" :key="col.key" @click="onHeaderClick(col.key)">
              <div class="azure-audit-log__th-inner">
                <span>{{ columnLabel(col) }}</span>
                <span v-if="sortKey === col.key" class="azure-audit-log__sort-arrow">{{
                  sortDir === "asc" ? "\u25B2" : "\u25BC"
                }}</span>
              </div>
              <div
                v-if="ci < columns.length - 1"
                class="azure-audit-log__resize-handle"
                @pointerdown.stop.prevent="startResize($event, ci)"
                @click.stop
              ></div>
            </th>
          </tr>
        </thead>
        <tbody>
          <template v-for="entry in sortedEntries" :key="entry.id">
            <tr
              :class="[
                'azure-audit-log__row',
                !entry.success && 'azure-audit-log__row--error',
                expandedId === entry.id && 'azure-audit-log__row--expanded',
              ]"
              @click="toggleDetail(entry.id)"
            >
              <td class="azure-audit-log__cell-time" :title="entry.timestamp">{{ formatTime(entry.timestamp) }}</td>
              <td>
                <span class="azure-audit-log__op">{{ entry.operation }}</span>
                <span v-if="entry.resourceType" class="azure-audit-log__resource">{{ entry.resourceType }}</span>
              </td>
              <td>
                <span :class="['azure-audit-log__cat', `azure-audit-log__cat--${entry.category}`]">{{
                  entry.category
                }}</span>
              </td>
              <td class="azure-audit-log__cell-project">
                {{ projectCell(entry) }}
              </td>
              <td>
                <span v-if="entry.success" class="azure-audit-log__status-ok">{{ entry.statusCode || "OK" }}</span>
                <span v-else class="azure-audit-log__status-err" :title="entry.errorMessage || ''">{{
                  entry.statusCode || "ERR"
                }}</span>
              </td>
              <td class="azure-audit-log__cell-dur">
                {{ entry.durationMs != null ? entry.durationMs + "ms" : "\u2014" }}
              </td>
              <td>
                <span v-if="entry.userInitiated" class="workspace-chip" style="font-size: 9px; padding: 0 4px"
                  >user</span
                >
                <span v-else style="font-size: 11px; color: var(--muted)">sync</span>
              </td>
            </tr>
            <!-- Expanded detail row -->
            <tr v-if="expandedId === entry.id" class="azure-audit-log__detail-row">
              <td colspan="7">
                <div class="azure-audit-log__detail">
                  <div class="azure-audit-log__detail-grid">
                    <span class="azure-audit-log__detail-label">Timestamp</span>
                    <span>{{ entry.timestamp }}</span>
                    <span class="azure-audit-log__detail-label">Method</span>
                    <span
                      ><strong>{{ entry.method }}</strong> {{ entry.statusCode || "" }}</span
                    >
                    <span class="azure-audit-log__detail-label">URL</span>
                    <span class="azure-audit-log__detail-url">{{ entry.url }}</span>
                    <span class="azure-audit-log__detail-label">{{ scopeLabel }}</span>
                    <span>{{ scopeCell(entry) }}</span>
                    <span class="azure-audit-log__detail-label">Connection</span>
                    <span>{{ entry.connectionId || "\u2014" }}</span>
                    <template v-if="hasOperationId && entry.operationId">
                      <span class="azure-audit-log__detail-label">Operation ID</span>
                      <code>{{ entry.operationId }}</code>
                    </template>
                    <template v-if="entry.errorMessage">
                      <span class="azure-audit-log__detail-label">Error</span>
                      <span class="azure-audit-log__detail-error">{{ entry.errorMessage }}</span>
                    </template>
                  </div>
                  <button
                    type="button"
                    class="button button--ghost azure-audit-log__copy-btn"
                    @click.stop="copyEntry(entry)"
                  >
                    {{ copiedId === entry.id ? "Copied!" : copyFailedId === entry.id ? "Failed" : "Copy to clipboard" }}
                  </button>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <div v-else-if="!loading && entriesError" class="azure-empty">
      <p style="color: var(--danger, #e53935)">Failed to load audit log: {{ entriesError }}</p>
    </div>
    <div v-else-if="!loading" class="azure-empty"><p>No audit log entries for the selected period.</p></div>

    <!-- Pagination -->
    <div v-if="total > pageSize" class="azure-audit-log__pagination">
      <button
        type="button"
        class="button button--ghost"
        :disabled="page <= 0"
        @click="
          page--;
          loadEntries();
        "
      >
        &laquo; Prev
      </button>
      <span>{{ page * pageSize + 1 }}&ndash;{{ Math.min((page + 1) * pageSize, total) }} of {{ total }}</span>
      <button
        type="button"
        class="button button--ghost"
        :disabled="(page + 1) * pageSize >= total"
        @click="
          page++;
          loadEntries();
        "
      >
        Next &raquo;
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount, reactive } from "vue";
import { useAppStore } from "../../../stores/app.js";
import CustomSelect from "../../common/CustomSelect.vue";
import { downloadTextFile } from "../../../app/helpers.js";
import { formatRelativeUntil } from "./azurePipelineFormat.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { providerFromCredentialSystem, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";

const filterCategoryOptions = [
  { value: "", label: "All operations" },
  { value: "read", label: "Read" },
  { value: "write", label: "Write" },
];
const filterSuccessOptions = [
  { value: "", label: "All status" },
  { value: "true", label: "Success" },
  { value: "false", label: "Error" },
];
const filterSourceOptions = [
  { value: "", label: "All sources" },
  { value: "user", label: "User" },
  { value: "sync", label: "Sync" },
];
const filterRangeOptions = [
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

const props = withDefaults(defineProps<{ provider?: string }>(), { provider: "azure" });

const appStore = useAppStore();
function getApi() {
  return appStore.getApi();
}
// How each provider's audit entries read. The record is exhaustive: a provider added to the registry fails
// typecheck here. An unknown provider has none and the log says so instead of reading Azure's.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AuditEntry = Record<string, any>;
interface AuditShape {
  api: { query: string; stats: string };
  /** Label of the "scope" detail row. */
  scopeLabel: string;
  /** Entries carry an operation ID: the search box finds it, and the details and the copy show it. */
  hasOperationId: boolean;
  /** Replaces the label of the `project` column, when the provider's entries name something else there. */
  projectColumnLabel?: string;
  /** Field the `project` column sorts by. */
  projectSortField: string;
  projectCell: (entry: AuditEntry) => string;
  scopeCell: (entry: AuditEntry) => string;
  exportColumns: () => string[];
  /** The project / organization lines of a copied entry. */
  copyScopeLines: (entry: AuditEntry) => string[];
}
const DASH = "\u2014";
const ownerRepo = (entry: AuditEntry): string => (entry.owner ? `${entry.owner}/${entry.repository}` : DASH);
const AUDIT_SHAPES: Record<ReviewProviderId, AuditShape> = {
  "azure-devops": {
    api: { query: "queryAzureAuditLog", stats: "getAzureAuditStats" },
    scopeLabel: "Organization",
    hasOperationId: false,
    projectSortField: "project",
    projectCell: (entry) => entry.project || DASH,
    scopeCell: (entry) => entry.organization || DASH,
    exportColumns: () => EXPORT_COLUMNS,
    copyScopeLines: (entry) => [`Project: ${entry.project || "-"}`, `Organization: ${entry.organization || "-"}`],
  },
  github: {
    api: { query: "queryGitHubAuditLog", stats: "getGitHubAuditStats" },
    scopeLabel: "Repository",
    hasOperationId: true,
    projectSortField: "project",
    projectCell: ownerRepo,
    scopeCell: ownerRepo,
    exportColumns: () => EXPORT_COLUMNS,
    copyScopeLines: (entry) => [`Project: ${entry.project || "-"}`, `Organization: ${entry.organization || "-"}`],
  },
  gitea: {
    api: { query: "", stats: "" },
    scopeLabel: "Repository",
    hasOperationId: true,
    projectSortField: "repository",
    projectCell: ownerRepo,
    scopeCell: ownerRepo,
    exportColumns: () => EXPORT_COLUMNS,
    copyScopeLines: (entry) => [`Repository: ${ownerRepo(entry)}`],
  },
  gitlab: {
    api: { query: "queryGitLabAuditLog", stats: "getGitLabAuditStats" },
    scopeLabel: "Project / MR",
    hasOperationId: false,
    // GitLab entries name a project and a merge request in that column, and have no `project` field.
    projectColumnLabel: "Project / MR",
    projectSortField: "projectPath",
    projectCell: (entry) => gitlabTarget(entry),
    scopeCell: (entry) => gitlabTarget(entry),
    exportColumns: () => GITLAB_EXPORT_COLUMNS,
    copyScopeLines: (entry) => [`Project / MR: ${gitlabTarget(entry)}`],
  },
};
// The prop uses the credential-system vocabulary (`azure` | `github` | `gitlab`).
const providerId = computed(() => providerFromCredentialSystem(props.provider));
const auditShape = computed(() => {
  const id = providerId.value;
  // eslint-disable-next-line security/detect-object-injection -- id is a registry id
  return id ? AUDIT_SHAPES[id] : null;
});
const auditApi = computed(() => auditShape.value?.api ?? null);
const scopeLabel = computed(() => auditShape.value?.scopeLabel ?? "Scope");
const hasOperationId = computed(() => auditShape.value?.hasOperationId === true);
const searchPlaceholder = computed(() => {
  if (hasOperationId.value) return "Search or enter an operation ID…";
  return "Search…";
});

function projectCell(entry: AuditEntry): string {
  return auditShape.value?.projectCell(entry) ?? DASH;
}

function scopeCell(entry: AuditEntry): string {
  return auditShape.value?.scopeCell(entry) ?? DASH;
}

// A GitLab call names its project by numeric id or by path, and a merge request by iid (`!42`).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function gitlabTarget(entry: Record<string, any>): string {
  const project = entry.projectPath || entry.projectId;
  if (!project) return DASH;
  return entry.mrIid ? `${project}!${entry.mrIid}` : String(project);
}

const filterCategory = ref("");
const filterSuccess = ref("");
const filterSource = ref("");
const filterRange = ref("24h");
const searchText = ref("");
let searchDebounce: ReturnType<typeof setTimeout> | null = null;
const loading = ref(false);
const entriesError = ref("");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const entries = ref<Record<string, any>[]>([]);
const total = ref(0);
const page = ref(0);
const pageSize = 50;
const expandedId = ref<unknown>(null);
const copiedId = ref<unknown>(null);
const copyFailedId = ref<unknown>(null);
const sortKey = ref("id");
const sortDir = ref<"asc" | "desc">("desc");
const stats = ref({ total: 0, successCount: 0, errorCount: 0, readCount: 0, writeCount: 0, avgDurationMs: 0 });

const columns = reactive([
  { key: "timestamp", label: "Time", width: 90, minWidth: 60 },
  { key: "operation", label: "Operation", width: 200, minWidth: 100 },
  { key: "category", label: "Category", width: 80, minWidth: 50 },
  { key: "project", label: "Project", width: 140, minWidth: 60 },
  { key: "statusCode", label: "Status", width: 70, minWidth: 45 },
  { key: "durationMs", label: "Duration", width: 80, minWidth: 50 },
  { key: "userInitiated", label: "Source", width: 60, minWidth: 40 },
]);

function columnLabel(col: { key: string; label: string }): string {
  return (col.key === "project" && auditShape.value?.projectColumnLabel) || col.label;
}

// --- Sorting ---
function toggleSort(key: string) {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === "asc" ? "desc" : "asc";
  } else {
    sortKey.value = key;
    sortDir.value = key === "durationMs" || key === "statusCode" ? "desc" : "asc";
  }
}

const sortedEntries = computed(() => {
  const key = sortKey.value;
  const dir = sortDir.value === "asc" ? 1 : -1;
  return [...entries.value].sort((a, b) => {
    const field = key === "project" && auditShape.value ? auditShape.value.projectSortField : key;
    let av = a[field];
    let bv = b[field];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === "boolean") {
      av = av ? 1 : 0;
      bv = (bv as boolean) ? 1 : 0;
    }
    if (typeof av === "number") return (av - (bv as number)) * dir;
    return String(av).localeCompare(String(bv)) * dir;
  });
});

// --- Column resize ---
let resizeCol = -1;
let resizeStartX = 0;
let resizeStartW = 0;
let resizePointerId = -1;
// The click that ends a drag lands on the header cell, not on the handle,
// whenever the pointer is released past it; it must not re-sort the column.
let resizeEndedAt = -Infinity;
const RESIZE_CLICK_GRACE_MS = 400;

function onHeaderClick(key: string) {
  if (resizeCol >= 0 || performance.now() - resizeEndedAt < RESIZE_CLICK_GRACE_MS) return;
  toggleSort(key);
}

function startResize(event: PointerEvent, colIndex: number) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  // A drag whose end never arrived (window lost focus mid-drag) must not lock resizing.
  if (resizeCol >= 0) onResizeEnd();
  resizeCol = colIndex;
  resizePointerId = event.pointerId;
  resizeStartX = event.clientX;
  resizeStartW = columns[colIndex].width;
  document.addEventListener("pointermove", onResizeMove);
  document.addEventListener("pointerup", onResizeEnd);
  document.addEventListener("pointercancel", onResizeEnd);
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
}

function onResizeMove(event: PointerEvent) {
  if (resizeCol < 0 || event.pointerId !== resizePointerId) return;
  if (event.pointerType === "mouse" && event.buttons === 0) {
    onResizeEnd();
    return;
  }
  const delta = event.clientX - resizeStartX;
  columns[resizeCol].width = Math.max(columns[resizeCol].minWidth, resizeStartW + delta);
}

function onResizeEnd(event?: PointerEvent) {
  if (event && event.pointerId !== resizePointerId) return;
  resizeEndedAt = performance.now();
  resizeCol = -1;
  resizePointerId = -1;
  document.removeEventListener("pointermove", onResizeMove);
  document.removeEventListener("pointerup", onResizeEnd);
  document.removeEventListener("pointercancel", onResizeEnd);
  document.body.style.cursor = "";
  document.body.style.userSelect = "";
}

// --- Detail expand + copy ---
function toggleDetail(id: unknown) {
  expandedId.value = expandedId.value === id ? null : id;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function copyEntry(entry: Record<string, any>) {
  const text = [
    `Timestamp: ${entry.timestamp}`,
    `Operation: ${entry.operation} (${entry.category})`,
    `Method: ${entry.method} ${entry.statusCode || ""}`,
    `URL: ${entry.url}`,
    ...(auditShape.value?.copyScopeLines(entry) ?? []),
    `Connection: ${entry.connectionId || "-"}`,
    hasOperationId.value && entry.operationId ? `Operation ID: ${entry.operationId}` : "",
    `Duration: ${entry.durationMs != null ? entry.durationMs + "ms" : "-"}`,
    `Source: ${entry.userInitiated ? "user" : "sync"}`,
    entry.errorMessage ? `Error: ${entry.errorMessage}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    await navigator.clipboard.writeText(text);
    copiedId.value = entry.id;
    setTimeout(() => {
      if (copiedId.value === entry.id) copiedId.value = null;
    }, 2000);
  } catch {
    copyFailedId.value = entry.id;
    setTimeout(() => {
      if (copyFailedId.value === entry.id) copyFailedId.value = null;
    }, 2000);
  }
}

// --- Search debounce ---
function onSearchInput() {
  if (searchDebounce != null) clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => loadData(), 300);
}

// --- Data loading ---
function rangeToFrom(range: string): string {
  const now = new Date();
  if (range === "24h") return new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  if (range === "7d") return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
}

function buildFilters(): Record<string, unknown> {
  const f: Record<string, unknown> = { from: rangeToFrom(filterRange.value) };
  if (filterCategory.value) f["category"] = filterCategory.value;
  if (filterSuccess.value === "true") f["success"] = true;
  else if (filterSuccess.value === "false") f["success"] = false;
  if (filterSource.value === "user") f["userInitiated"] = true;
  else if (filterSource.value === "sync") f["userInitiated"] = false;
  if (searchText.value.trim()) f["search"] = searchText.value.trim();
  return f;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function queryFnOf(): ((args: Record<string, unknown>) => Promise<any>) | undefined {
  if (providerId.value === "gitea")
    return (filters) =>
      getApi()?.giteaRequest?.({ operation: "audit", ...filters }) ??
      Promise.reject(new Error("Gitea is unavailable."));
  const api = getApi() as unknown as
    Record<string, ((args: Record<string, unknown>) => Promise<unknown>) | undefined> | undefined;
  return auditApi.value ? api?.[auditApi.value.query] : undefined;
}

async function loadEntries() {
  loading.value = true;
  entriesError.value = "";
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queryFn = queryFnOf() as ((args: Record<string, unknown>) => Promise<any>) | undefined;
    if (!queryFn) throw new Error(`The audit log is not available for the provider “${props.provider}”.`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = await queryFn?.({
      ...buildFilters(),
      limit: pageSize,
      offset: page.value * pageSize,
    });
    entries.value = result?.entries || [];
    total.value = result?.total || 0;
  } catch (err) {
    console.warn("Audit log query failed:", err);
    entries.value = [];
    total.value = 0;
    entriesError.value = (err as Error)?.message || "Failed to load audit log entries.";
  } finally {
    loading.value = false;
  }
}

async function loadStats() {
  try {
    if (providerId.value === "gitea") {
      stats.value = (await getApi()?.giteaRequest?.({
        operation: "audit-stats",
        ...buildFilters(),
      })) as typeof stats.value;
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const statsFn: ((args: Record<string, unknown>) => Promise<any>) | undefined = auditApi.value
      ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (getApi() as any)[auditApi.value.stats]
      : undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stats.value = await (statsFn as any)?.(buildFilters());
  } catch {}
}

async function loadData() {
  page.value = 0;
  expandedId.value = null;
  await Promise.all([loadEntries(), loadStats()]);
}

// --- Export (CSV / JSON) ---
const exporting = ref(false);
const EXPORT_COLUMNS = [
  "timestamp",
  "operation",
  "category",
  "method",
  "statusCode",
  "success",
  "durationMs",
  "userInitiated",
  "project",
  "organization",
  "resourceType",
  "resourceId",
  "summary",
  "errorMessage",
  "url",
  "connectionId",
];

// GitLab entries name the project by id or path and the merge request by iid instead of an Azure organization.
const GITLAB_EXPORT_COLUMNS = [
  ...EXPORT_COLUMNS.filter((c) => c !== "project" && c !== "organization"),
  "projectId",
  "projectPath",
  "mrIid",
  "requestId",
];
const exportColumns = () => auditShape.value?.exportColumns() ?? [];

// Page through the audit query (capped at 500/page server-side) up to a sane
// ceiling so a download reflects all matching entries, not just the visible page.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchAllEntries(): Promise<Record<string, any>[]> {
  const queryFn = queryFnOf();
  if (!queryFn) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: Record<string, any>[] = [];
  const EXPORT_PAGE = 500;
  const MAX_ROWS = 10000;
  let offset = 0;
  while (out.length < MAX_ROWS) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = await queryFn({ ...buildFilters(), limit: EXPORT_PAGE, offset });
    const batch = result?.entries || [];
    out.push(...batch);
    const total = result?.total ?? out.length;
    offset += EXPORT_PAGE;
    if (batch.length < EXPORT_PAGE || out.length >= total) break;
  }
  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toCsv(rows: Record<string, any>[]): string {
  const esc = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = exportColumns().join(",");
  const lines = rows.map((r) =>
    exportColumns()
      .map((c) => esc(r[c]))
      .join(","),
  );
  return [header, ...lines].join("\n");
}

async function exportLog(format: "csv" | "json"): Promise<void> {
  if (exporting.value) return;
  exporting.value = true;
  try {
    const rows = await fetchAllEntries();
    const provider = props.provider;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    if (format === "csv") {
      downloadTextFile(`${provider}-audit-log-${stamp}.csv`, toCsv(rows), "text/csv;charset=utf-8");
    } else {
      downloadTextFile(`${provider}-audit-log-${stamp}.json`, JSON.stringify(rows, null, 2), "application/json");
    }
  } catch (err) {
    useNotificationStore().showError("Audit log export failed", err);
  } finally {
    exporting.value = false;
  }
}

function formatTime(iso: string) {
  if (!iso) return "\u2014";
  try {
    // Under 24h: same "just now / Xm ago / Xh ago" shared with the Azure
    // Pipelines views. Beyond that, this table (spanning up to 30 days of
    // audit entries) switches to an absolute date instead of "Xd ago" \u2014
    // that's specific to this view, so it stays local.
    return formatRelativeUntil(iso, 86_400_000, (dateStr) => {
      const d = new Date(dateStr);
      return (
        d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
        " " +
        d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
      );
    });
  } catch {
    return iso;
  }
}

watch([filterCategory, filterSuccess, filterSource, filterRange], () => loadData());

onMounted(() => loadData());
onBeforeUnmount(() => {
  if (resizeCol >= 0) onResizeEnd();
});
</script>

<style scoped>
.azure-audit-log {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}

.azure-audit-log__filters {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}

.azure-audit-log__select {
  background: var(--panel);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 3px 6px;
  font-size: 11px;
  cursor: pointer;
}

/* CustomSelect fills its container by default; in this horizontal filter bar
   that would stretch/wrap each combobox, so pin them to a compact width via
   CustomSelect's `--cs-width` knob. */
.azure-audit-log__select {
  flex: 0 0 auto;
  --cs-width: 150px;
}

.azure-audit-log__search {
  background: var(--panel);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 3px 8px;
  font-size: 11px;
  width: 140px;
  outline: none;
}

.azure-audit-log__search:focus {
  border-color: var(--accent);
}

.azure-audit-log__search::placeholder {
  color: var(--muted);
}

.azure-audit-log__stats {
  display: flex;
  gap: 12px;
  padding: 6px 8px;
  background: var(--panel);
  border-radius: 4px;
  font-size: 11px;
  color: var(--muted);
}

.azure-audit-log__stat-ok {
  color: var(--accent);
}
.azure-audit-log__stat-err {
  color: var(--error, #e55);
}

.azure-audit-log__table-wrap {
  overflow-x: auto;
}

.azure-audit-log__table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
  table-layout: fixed;
}

.azure-audit-log__table th {
  position: relative;
  text-align: left;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  overflow: hidden;
}

.azure-audit-log__table th:hover {
  color: var(--fg);
}

.azure-audit-log__th-inner {
  display: flex;
  align-items: center;
  gap: 3px;
}

.azure-audit-log__sort-arrow {
  font-size: 8px;
  color: var(--accent);
}

.azure-audit-log__resize-handle {
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  width: 5px;
  cursor: col-resize;
  background: transparent;
  touch-action: none;
}

@media (any-pointer: coarse) {
  .azure-audit-log__resize-handle {
    width: 12px;
  }
}

.azure-audit-log__resize-handle:hover {
  background: var(--accent);
  opacity: 0.4;
}

.azure-audit-log__table td {
  padding: 3px 8px;
  border-bottom: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.05));
  vertical-align: middle;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.azure-audit-log__row {
  cursor: pointer;
  transition: background 0.1s;
}

.azure-audit-log__row:hover {
  background: rgba(var(--tint), 0.03);
}

.azure-audit-log__row--error {
  background: rgba(238, 85, 85, 0.06);
}

.azure-audit-log__row--error:hover {
  background: rgba(238, 85, 85, 0.1);
}

.azure-audit-log__row--expanded {
  background: rgba(var(--tint), 0.04);
}

.azure-audit-log__detail-row td {
  padding: 0 8px 8px;
  border-bottom: 1px solid var(--border);
  white-space: normal;
  overflow: visible;
}

.azure-audit-log__detail {
  padding: 8px 12px;
  background: rgba(var(--tint), 0.02);
  border-radius: 4px;
  border-left: 3px solid var(--accent);
}

.azure-audit-log__detail-grid {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 3px 12px;
  font-size: 11px;
  align-items: baseline;
}

.azure-audit-log__detail-label {
  color: var(--muted);
  font-weight: 600;
  white-space: nowrap;
}

.azure-audit-log__detail-url {
  word-break: break-all;
  font-family: monospace;
  font-size: 10px;
  color: var(--muted);
}

.azure-audit-log__detail-error {
  color: var(--error, #e55);
  word-break: break-word;
}

.azure-audit-log__copy-btn {
  margin-top: 6px;
  font-size: 10px;
  padding: 2px 8px;
}

.azure-audit-log__cell-time {
  color: var(--muted);
}

.azure-audit-log__cell-project {
  overflow: hidden;
  text-overflow: ellipsis;
}

.azure-audit-log__cell-dur {
  text-align: right;
  color: var(--muted);
}

.azure-audit-log__op {
  font-weight: 500;
}

.azure-audit-log__resource {
  margin-left: 4px;
  color: var(--muted);
  font-size: 10px;
}

.azure-audit-log__cat {
  display: inline-block;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: 600;
}

.azure-audit-log__cat--read {
  background: rgba(100, 180, 255, 0.15);
  color: #6ab4ff;
}

.azure-audit-log__cat--write {
  background: rgba(255, 180, 60, 0.15);
  color: #ffb43c;
}

.azure-audit-log__status-ok {
  color: var(--accent);
}

.azure-audit-log__status-err {
  color: var(--error, #e55);
  cursor: help;
}

.azure-audit-log__pagination {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: center;
  padding: 4px 0;
  font-size: 11px;
  color: var(--muted);
}
</style>
