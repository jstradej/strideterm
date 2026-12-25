import type { Component } from "vue";

export type TabId =
  "alerts" | "attachments" | "agents" | "automations" | "telegram" | "approvals" | "performance" | "notes" | "usage";

export type MenuTab = { id: TabId; label: string; icon?: Component };
