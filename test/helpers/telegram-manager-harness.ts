/**
 * Shared set-up for the `telegram-manager*.test.ts` files: fake credential store, connection and workspace builders.
 */
import { vi } from "vitest";
import type { TelegramConnectionConfig, TelegramWorkspaceInfo } from "../../electron/backend/telegram-manager.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function makeCredentialStore(secrets: Record<string, string> = {}) {
  return {
    hasSecret: vi.fn((ref: string) => ref in secrets),
    getSecret: vi.fn((ref: string) => secrets[ref] ?? null),
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
    listRefs: vi.fn(() => Object.keys(secrets)),
    isEncryptionAvailable: vi.fn(() => true),
  };
}

export function makeConnection(overrides: Partial<TelegramConnectionConfig> = {}): TelegramConnectionConfig {
  return {
    id: "tg-1",
    label: "Test",
    botTokenRef: "cred:tg-1",
    chatId: "12345",
    enabled: true,
    pollSeconds: 5,
    forwardKinds: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// setWorkspacesGetter — /status and /workspaces commands
// ---------------------------------------------------------------------------

export function makeWorkspace(overrides: Partial<TelegramWorkspaceInfo> = {}): TelegramWorkspaceInfo {
  return {
    id: "ws-1",
    name: "myproject",
    cwd: "/home/user/myproject",
    kind: "workspace",
    panels: [{ id: "panel-1", title: "bash" }],
    task: null,
    ...overrides,
  };
}
